/** Bounded S3 response-body reading. Imports only Node built-ins.
 *
 * `@smithy/node-http-handler` clears its `requestTimeout` as soon as response
 * headers arrive, so a host that stalls mid-body would otherwise hold a socket
 * and the awaiting request forever. Every chunk wait here is bounded by an
 * idle watchdog; overflow and stalls destroy the underlying stream at once. */
import { Readable } from 'node:stream';

export class S3StreamIdleTimeoutError extends Error {
    readonly code = 'ERR_S3_STREAM_IDLE_TIMEOUT';
    constructor(readonly idleTimeoutMs: number) {
        super(`S3 response body stalled for ${idleTimeoutMs} ms`);
        this.name = 'TimeoutError';
    }
}

export class S3StreamLimitError extends Error {
    readonly code = 'ERR_S3_STREAM_LIMIT';
    constructor(readonly maxBytes: number) {
        super(`S3 response body exceeded ${maxBytes} bytes`);
        this.name = 'S3StreamLimitError';
    }
}

export interface BoundedStreamOptions {
    /** Longest wait for any single chunk (including the first and end-of-stream). */
    idleTimeoutMs: number;
    /** Abort as soon as more than this many bytes arrive. */
    maxBytes?: number;
    /** Receives each chunk in order, e.g. to update a digest without buffering. */
    onChunk?: (chunk: Uint8Array) => void;
    /** Optional overall cancellation. */
    signal?: AbortSignal;
}

interface ChunkSource {
    next(): Promise<IteratorResult<unknown>>;
    abort(reason: Error): void;
    close(completed: boolean): Promise<void>;
}

type WebStream = ReadableStream<Uint8Array>;

function isWebStream(value: unknown): value is WebStream {
    return Boolean(value) && typeof (value as WebStream).getReader === 'function';
}

const ignoreError = () => {};

/** Destroying a Node stream with an error emits 'error'. The async iterator
 * attaches its listeners only once reading starts, so a destroy before the
 * first read (pre-aborted signal) or after the iterator has finished would
 * otherwise be an uncaught exception. The read still rejects with the failure. */
function observeErrors(stream: Readable): void {
    if (!stream.listeners('error').includes(ignoreError)) stream.on('error', ignoreError);
}

function nodeSource(stream: Readable): ChunkSource {
    observeErrors(stream);
    const iterator = stream[Symbol.asyncIterator]() as AsyncIterator<unknown>;
    return {
        next: () => iterator.next(),
        abort: (reason) => {
            if (!stream.destroyed) stream.destroy(reason);
        },
        close: async () => {
            // Completed iterators auto-destroy; early exits must free the socket.
            if (!stream.destroyed) stream.destroy();
        },
    };
}

function webSource(stream: WebStream): ChunkSource {
    const reader = stream.getReader();
    let done = false;
    return {
        next: async () => {
            const result = await reader.read();
            if (result.done) done = true;
            return result;
        },
        abort: (reason) => {
            done = true;
            reader.cancel(reason).catch(() => {});
        },
        close: async (completed) => {
            // Cancellation closes the reader immediately, but upstream cleanup can stall.
            if (!completed && !done) reader.cancel().catch(() => {});
            try { reader.releaseLock(); } catch { /* A pending read keeps the lock until cancellation settles. */ }
        },
    };
}

function staticSource(bytes: Uint8Array): ChunkSource {
    let consumed = false;
    return {
        next: async () => {
            if (consumed) return { done: true, value: undefined };
            consumed = true;
            return { done: false, value: bytes };
        },
        abort: () => { consumed = true; },
        close: async () => {},
    };
}

function toChunkSource(body: unknown): ChunkSource {
    if (body instanceof Readable) return nodeSource(body);
    if (isWebStream(body)) return webSource(body);
    if (body instanceof Uint8Array) return staticSource(body);
    if (typeof body === 'string') return staticSource(Buffer.from(body, 'utf8'));
    const mixin = body as { transformToWebStream?: () => unknown } | null | undefined;
    if (mixin && typeof mixin.transformToWebStream === 'function') {
        const stream = mixin.transformToWebStream();
        if (isWebStream(stream)) return webSource(stream);
    }
    if (body && typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
        // Prefetching can strand iterator cleanup behind another read after overflow.
        return nodeSource(Readable.from(body as AsyncIterable<unknown>, { highWaterMark: 0 }));
    }
    throw new TypeError('Unsupported S3 response body');
}

function toBytes(chunk: unknown): Uint8Array {
    if (chunk instanceof Uint8Array) return chunk;
    if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
    throw new TypeError('Unsupported S3 response chunk');
}

function abortReason(signal: AbortSignal): Error {
    const reason: unknown = signal.reason;
    return reason instanceof Error ? reason : Object.assign(new Error('S3 response body read aborted'), { name: 'AbortError' });
}

function positiveTimeout(value: number): number {
    if (!Number.isFinite(value) || value <= 0) throw new RangeError('idleTimeoutMs must be a positive number');
    return value;
}

/** Streams a body through `onChunk` and returns its byte count. The body is
 * always released: completed, overflowed, stalled or aborted. */
export async function consumeBoundedStream(body: unknown, options: BoundedStreamOptions): Promise<number> {
    const idleTimeoutMs = positiveTimeout(options.idleTimeoutMs);
    const maxBytes = options.maxBytes;
    const source = toChunkSource(body);
    let total = 0;
    let completed = false;
    let failure: Error | undefined;
    let rejectPending: ((error: Error) => void) | undefined;
    const fail = (error: Error) => {
        if (!failure) {
            failure = error;
            source.abort(error);
        }
        rejectPending?.(failure);
    };
    const timer = setTimeout(() => fail(new S3StreamIdleTimeoutError(idleTimeoutMs)), idleTimeoutMs);
    const signal = options.signal;
    const onAbort = () => fail(abortReason(signal!));
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
        if (signal?.aborted) onAbort();
        for (;;) {
            if (failure) throw failure;
            const result = await new Promise<IteratorResult<unknown>>((resolve, reject) => {
                rejectPending = reject;
                let pending: Promise<IteratorResult<unknown>>;
                try { pending = source.next(); }
                catch (error) { reject(error); return; }
                pending.then(resolve, reject);
            });
            rejectPending = undefined;
            if (failure) throw failure;
            if (result.done) {
                completed = true;
                return total;
            }
            const chunk = toBytes(result.value);
            if (chunk.byteLength === 0) {
                // No byte progress. Let the watchdog run even on immediately resolved reads.
                await new Promise<void>(resolve => setImmediate(resolve));
                continue;
            }
            timer.refresh();
            total += chunk.byteLength;
            if (maxBytes !== undefined && total > maxBytes) {
                fail(new S3StreamLimitError(maxBytes));
                throw failure;
            }
            options.onChunk?.(chunk);
        }
    } finally {
        rejectPending = undefined;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        await source.close(completed);
    }
}

/** Buffers a bounded body. Use only with a small `maxBytes`. The result owns
 * its whole ArrayBuffer (never a slice of Node's shared pool), so callers may
 * expose `.buffer` safely. */
export async function readBoundedBytes(body: unknown, options: Omit<BoundedStreamOptions, 'onChunk'>): Promise<Buffer> {
    const chunks: Uint8Array[] = [];
    // A source may reuse its backing buffer as soon as we ask for the next chunk.
    const total = await consumeBoundedStream(body, { ...options, onChunk: (chunk) => { chunks.push(new Uint8Array(chunk)); } });
    const bytes = Buffer.allocUnsafeSlow(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
}

/** Releases an unread body without waiting for it. */
export function discardBody(body: unknown): void {
    try {
        if (body instanceof Readable) {
            observeErrors(body);
            if (!body.destroyed) body.destroy();
        } else if (isWebStream(body)) {
            body.cancel().catch(() => {});
        } else if (body && typeof body === 'object' && !(body instanceof Uint8Array)) {
            // SDK mixins and async iterables need the same teardown as a started read.
            toChunkSource(body).close(false).catch(() => {});
        }
    } catch { /* Best effort only. */ }
}
