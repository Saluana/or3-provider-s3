import { createServer, get, type IncomingMessage, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    consumeBoundedStream,
    discardBody,
    readBoundedBytes,
    S3StreamIdleTimeoutError,
    S3StreamLimitError,
} from '../s3-stream';

// Failures: a host that stalls mid-body after headers (the SDK request timeout
// has already been cleared), an oversized body buffered into memory, or a
// socket/timer left behind after an early exit.
function stallingNodeStream(first: string) {
    const stream = new PassThrough();
    stream.write(first);
    return stream;
}

function stallingWebStream(first: string) {
    let cancelled: unknown = 'not-cancelled';
    const stream = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(first)); },
        cancel(reason) { cancelled = reason; },
    });
    return { stream, cancelled: () => cancelled };
}

describe('bounded S3 body reads', () => {
    it.each([
        ['Node Readable', () => Readable.from([Buffer.from('ab'), Buffer.from('c')])],
        ['Web ReadableStream', () => new Response('abc').body!],
        ['Async iterable', async function* () { yield 'ab'; yield 'c'; }],
        ['SDK mixin', () => ({ transformToWebStream: () => new Response('abc').body! })],
        ['Uint8Array', () => new TextEncoder().encode('abc')],
    ])('reads a complete %s body', async (_label, body) => {
        expect((await readBoundedBytes(body(), { idleTimeoutMs: 1_000, maxBytes: 3 })).toString()).toBe('abc');
    });

    it('preserves bytes when a Web body reuses its buffer on the next pull', async () => {
        const scratch = new Uint8Array(2);
        let pulls = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                scratch.set(++pulls === 1 ? [97, 98] : [99, 100]);
                controller.enqueue(scratch);
                if (pulls === 2) controller.close();
            },
        }, { highWaterMark: 0 });
        const bytes = await readBoundedBytes(body, { idleTimeoutMs: 1_000, maxBytes: 4 });
        expect(bytes.toString()).toBe('abcd');
    });

    it('returns bytes that own their whole ArrayBuffer', async () => {
        const bytes = await readBoundedBytes(Readable.from([Buffer.from('ab'), Buffer.from('c')]), { idleTimeoutMs: 1_000 });
        expect(bytes.byteOffset).toBe(0);
        expect(bytes.buffer.byteLength).toBe(3);
        expect(new Uint8Array(bytes.buffer)).toEqual(new Uint8Array([97, 98, 99]));
    });

    it('streams chunks through onChunk without buffering and reports the byte count', async () => {
        const seen: string[] = [];
        const total = await consumeBoundedStream(Readable.from(['ab', 'cd']), {
            idleTimeoutMs: 1_000, onChunk: (chunk) => { seen.push(Buffer.from(chunk).toString()); },
        });
        expect(total).toBe(4);
        expect(seen).toEqual(['ab', 'cd']);
    });

    it('destroys a Node body that stalls mid-stream', async () => {
        const stream = stallingNodeStream('partial');
        const started = Date.now();
        const error = await consumeBoundedStream(stream, { idleTimeoutMs: 50 }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(S3StreamIdleTimeoutError);
        expect(error).toMatchObject({ name: 'TimeoutError', code: 'ERR_S3_STREAM_IDLE_TIMEOUT' });
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(stream.destroyed).toBe(true);
    });

    it('cancels a Web body that stalls mid-stream', async () => {
        const { stream, cancelled } = stallingWebStream('partial');
        await expect(consumeBoundedStream(stream, { idleTimeoutMs: 50 })).rejects.toBeInstanceOf(S3StreamIdleTimeoutError);
        expect(cancelled()).toBeInstanceOf(S3StreamIdleTimeoutError);
    });

    it('times out a body that never sends its first byte', async () => {
        const stream = new PassThrough();
        await expect(consumeBoundedStream(stream, { idleTimeoutMs: 50 })).rejects.toBeInstanceOf(S3StreamIdleTimeoutError);
        expect(stream.destroyed).toBe(true);
    });

    it('times out when a Web body keeps sending empty chunks without any bytes', async () => {
        vi.useFakeTimers();
        try {
            const cancelled = vi.fn();
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    setTimeout(() => controller.enqueue(new Uint8Array()), 30);
                    setTimeout(() => controller.enqueue(new Uint8Array()), 60);
                },
                cancel: cancelled,
            });
            const read = consumeBoundedStream(body, { idleTimeoutMs: 100 }).catch(error => error);
            await vi.advanceTimersByTimeAsync(100);
            expect(cancelled).toHaveBeenCalledOnce();
            expect(await read).toBeInstanceOf(S3StreamIdleTimeoutError);
        } finally { vi.useRealTimers(); }
    });

    it('keeps reading while chunks keep arriving within the idle window', async () => {
        const stream = new PassThrough();
        let sent = 0;
        const timer = setInterval(() => {
            if (sent++ < 6) stream.write('x');
            else { clearInterval(timer); stream.end(); }
        }, 20);
        // Total duration exceeds one idle window; each gap does not.
        await expect(consumeBoundedStream(stream, { idleTimeoutMs: 80 })).resolves.toBe(6);
    });

    it('aborts as soon as a body exceeds maxBytes', async () => {
        const stream = stallingNodeStream('0123456789');
        await expect(consumeBoundedStream(stream, { idleTimeoutMs: 5_000, maxBytes: 4 }))
            .rejects.toBeInstanceOf(S3StreamLimitError);
        expect(stream.destroyed).toBe(true);
    });

    it('stops an async iterable at overflow without starting a second read', async () => {
        const blocked = Promise.withResolvers<void>();
        let reads = 0;
        let released = false;
        async function* body() {
            try {
                reads++;
                yield Buffer.from('too large');
                reads++;
                await blocked.promise;
            } finally { released = true; }
        }
        try {
            await expect(consumeBoundedStream(body(), { idleTimeoutMs: 1_000, maxBytes: 2 }))
                .rejects.toBeInstanceOf(S3StreamLimitError);
            await new Promise<void>(resolve => setImmediate(resolve));
            expect({ reads, released }).toEqual({ reads: 1, released: true });
        } finally { blocked.resolve(); }
    });

    it('releases the body when onChunk throws', async () => {
        const stream = stallingNodeStream('chunk');
        await expect(consumeBoundedStream(stream, {
            idleTimeoutMs: 5_000, onChunk: () => { throw new Error('digest failed'); },
        })).rejects.toThrow('digest failed');
        expect(stream.destroyed).toBe(true);
    });

    it('reports a chunk handler failure even if Web stream cancellation stalls', async () => {
        const cleanup = Promise.withResolvers<void>();
        let cancelling = false;
        const body = new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(new Uint8Array([1])); },
            cancel() { cancelling = true; return cleanup.promise; },
        });
        const failure = new Error('digest failed');
        const read = consumeBoundedStream(body, {
            idleTimeoutMs: 100, onChunk: () => { throw failure; },
        }).catch(error => error);
        try {
            const result = await Promise.race([read, new Promise(resolve => setImmediate(resolve, 'pending'))]);
            expect(cancelling).toBe(true);
            expect(result).toBe(failure);
            expect(body.locked).toBe(false);
        } finally { cleanup.resolve(); }
    });

    it('honors an external abort signal', async () => {
        const stream = stallingNodeStream('partial');
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error('deadline')), 20);
        await expect(consumeBoundedStream(stream, { idleTimeoutMs: 5_000, signal: controller.signal }))
            .rejects.toThrow('deadline');
        expect(stream.destroyed).toBe(true);
    });

    it('propagates upstream stream errors', async () => {
        const stream = new PassThrough();
        setTimeout(() => stream.destroy(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), 10);
        await expect(consumeBoundedStream(stream, { idleTimeoutMs: 5_000 })).rejects.toMatchObject({ code: 'ECONNRESET' });
    });

    it('rejects invalid idle timeouts and unsupported bodies', async () => {
        await expect(consumeBoundedStream(Readable.from([]), { idleTimeoutMs: 0 })).rejects.toBeInstanceOf(RangeError);
        await expect(consumeBoundedStream({}, { idleTimeoutMs: 10 })).rejects.toBeInstanceOf(TypeError);
    });
});

// Failure: destroying a Node body with an error before the async iterator has
// attached its listeners (pre-aborted signal) or after the read has returned
// emits an unhandled 'error' event and crashes the host process.
describe('bounded S3 body reads never leak uncaught errors', () => {
    const noop = () => {};
    let server: Server | undefined;

    afterEach(async () => {
        if (!server) return;
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
        server = undefined;
    });

    /** Each body has delivered `first` (possibly nothing) and then stalls. */
    const bodies: Array<[string, (first: string) => Promise<unknown>]> = [
        ['PassThrough', async (first) => {
            const stream = new PassThrough();
            if (first) stream.write(first);
            return stream;
        }],
        ['Readable', async (first) => {
            const stream = new Readable({ read: noop });
            if (first) stream.push(first);
            return stream;
        }],
        ['IncomingMessage', async (first) => {
            server = createServer((_req, res) => {
                res.writeHead(200, { 'content-length': '100' });
                if (first) res.write(first);
                else res.flushHeaders();
            });
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            const req = get(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
            // As in the SDK's handler: request errors are observed for its lifetime.
            req.on('error', noop);
            const [res] = await once(req, 'response') as [IncomingMessage];
            if (first) await once(res, 'readable');
            return res;
        }],
        ['Web ReadableStream', async (first) => new ReadableStream<Uint8Array>({
            start(controller) { if (first) controller.enqueue(new TextEncoder().encode(first)); },
        })],
    ];

    async function withoutStrayErrors(run: () => Promise<unknown>): Promise<unknown> {
        const stray: unknown[] = [];
        const record = (error: unknown) => { stray.push(error); };
        process.on('uncaughtException', record);
        process.on('unhandledRejection', record);
        try {
            const outcome = await run().then(() => undefined, (error: unknown) => error);
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(stray).toEqual([]);
            return outcome;
        } finally {
            process.off('uncaughtException', record);
            process.off('unhandledRejection', record);
        }
    }

    const scenarios: Array<[string, string, (body: unknown) => Promise<unknown>, (error: unknown) => void]> = [
        ['a pre-aborted signal', 'ab', (body) => consumeBoundedStream(body, {
            idleTimeoutMs: 5_000, signal: AbortSignal.abort(new Error('deadline')),
        }), (error) => expect(error).toMatchObject({ message: 'deadline' })],
        ['a pre-aborted signal (buffered read)', 'ab', (body) => readBoundedBytes(body, {
            idleTimeoutMs: 5_000, signal: AbortSignal.abort(new Error('deadline')),
        }), (error) => expect(error).toMatchObject({ message: 'deadline' })],
        ['an overflow', 'abcdef', (body) => consumeBoundedStream(body, { idleTimeoutMs: 5_000, maxBytes: 2 }),
            (error) => expect(error).toBeInstanceOf(S3StreamLimitError)],
        ['a stall before the first chunk', '', (body) => consumeBoundedStream(body, { idleTimeoutMs: 50 }),
            (error) => expect(error).toBeInstanceOf(S3StreamIdleTimeoutError)],
        ['a stall after the first chunk', 'ab', (body) => consumeBoundedStream(body, { idleTimeoutMs: 50 }),
            (error) => expect(error).toBeInstanceOf(S3StreamIdleTimeoutError)],
    ];

    describe.each(bodies)('%s', (_kind, make) => {
        it.each(scenarios)('releases the body after %s', async (_label, first, read, check) => {
            const body = await make(first);
            check(await withoutStrayErrors(() => read(body)));
            if (body instanceof Readable) expect(body.destroyed).toBe(true);
        });
    });

    it('closes an unread async iterable without pulling a chunk', async () => {
        let closed = false;
        let pulled = false;
        const body = {
            [Symbol.asyncIterator]() { return this; },
            async next() { pulled = true; return { done: true, value: undefined }; },
            async return() { closed = true; return { done: true, value: undefined }; },
        };
        discardBody(body);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(closed).toBe(true);
        expect(pulled).toBe(false);
    });

    it('releases a discarded Node body without an uncaught error', async () => {
        const body = await bodies[2]![1]('ab');
        await withoutStrayErrors(async () => { discardBody(body); });
        expect((body as Readable).destroyed).toBe(true);
    });
});
