import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { createServer as createTlsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import {
    GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client,
} from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createHardenedS3Client,
    describeS3Error,
    destroyPooledS3Clients,
    getPooledS3Client,
    hashPrefix,
    logS3Diagnostic,
    pooledS3ClientCount,
    S3_ERROR_RESPONSE_MAX_BYTES,
    S3_XML_RESPONSE_MAX_BYTES,
    s3ClientFingerprint,
    type S3TransportConfig,
} from '../s3-client';
import { discardBody } from '../s3-stream';

const SECRET = 'very-secret-access-key-value';
const SESSION = 'session-token-value';
const base: S3TransportConfig = {
    endpoint: 'http://127.0.0.1:1', region: 'us-east-1', forcePathStyle: true,
    accessKeyId: 'AKIDEXAMPLE', secretAccessKey: SECRET, sessionToken: SESSION,
};

function handler(req: IncomingMessage, res: ServerResponse) {
    req.resume();
    res.writeHead(200, { 'content-length': '0', etag: '"e"' }).end();
}

async function listen(server: Server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return (server.address() as AddressInfo).port;
}

async function close(server: Server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function waves(client: S3Client, count: number) {
    for (let wave = 0; wave < 2; wave++) {
        await Promise.all(Array.from({ length: count }, (_, i) =>
            client.send(new HeadObjectCommand({ Bucket: 'bucket', Key: `wave-${wave}-${i}` }))));
    }
}

afterEach(() => {
    destroyPooledS3Clients();
    vi.restoreAllMocks();
});

describe('S3 client pool', () => {
    it('reuses one client per configuration and never retains raw secrets', () => {
        const first = getPooledS3Client(base);
        expect(getPooledS3Client({ ...base })).toBe(first);
        expect(getPooledS3Client({ ...base, secretAccessKey: 'rotated' })).not.toBe(first);
        expect(getPooledS3Client({ ...base, sessionToken: 'rotated' })).not.toBe(first);
        expect(getPooledS3Client({ ...base, endpoint: 'http://127.0.0.1:2' })).not.toBe(first);
        const fingerprint = s3ClientFingerprint(base);
        expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
        expect(fingerprint).not.toContain(SECRET);
        expect(fingerprint).not.toBe(s3ClientFingerprint({ ...base, sessionToken: undefined }));
    });

    it('bounds the pool and destroys evicted clients only after a grace period', () => {
        vi.useFakeTimers();
        try {
            const clients = Array.from({ length: 9 }, (_, i) => getPooledS3Client({ ...base, region: `region-${i}` }));
            const evicted = vi.spyOn(clients[0]!, 'destroy');
            expect(pooledS3ClientCount()).toBe(8);
            // The most recently used configuration survives eviction.
            expect(getPooledS3Client({ ...base, region: 'region-8' })).toBe(clients[8]);
            expect(evicted).not.toHaveBeenCalled();
            vi.advanceTimersByTime(120_000);
            expect(evicted).toHaveBeenCalledTimes(1);
            const live = vi.spyOn(clients[1]!, 'destroy');
            destroyPooledS3Clients();
            expect(live).toHaveBeenCalledTimes(1);
            expect(pooledS3ClientCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('tolerates clients without destroy()', () => {
        const client = getPooledS3Client(base) as unknown as { destroy?: unknown };
        client.destroy = undefined;
        expect(() => destroyPooledS3Clients()).not.toThrow();
    });
});

it.each(['promise', 'callback'] as const)('settles %s send during SDK retry backoff exactly once', async mode => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const client = createHardenedS3Client({ ...base, operationTimeoutMs: 100, maxAttempts: 2 });
    try {
        const first = Promise.withResolvers<void>();
        const handle = vi.spyOn(client.config.requestHandler, 'handle').mockImplementation(async () => {
            first.resolve();
            return {
                response: {
                    statusCode: 503,
                    headers: { 'content-type': 'application/xml', 'retry-after': '1' },
                    body: Readable.from([Buffer.from('<Error><Code>SlowDown</Code></Error>')]),
                },
            };
        });
        const command = new GetObjectCommand({ Bucket: 'bucket', Key: 'k' });
        const settled = vi.fn();
        if (mode === 'callback') expect(client.send(command, settled)).toBeUndefined();
        else void client.send(command).then(result => settled(null, result), settled);

        await first.promise;
        await vi.advanceTimersByTimeAsync(99);
        expect(handle).toHaveBeenCalledTimes(1);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        const options = handle.mock.calls[0]?.[1] as { abortSignal?: AbortSignal };
        expect(options.abortSignal?.aborted).toBe(true);
        expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError', code: 'ETIMEDOUT' }));
        await vi.runAllTimersAsync();
        expect(settled).toHaveBeenCalledTimes(1);
    } finally {
        client.destroy();
        vi.useRealTimers();
    }
});

it('honors an earlier caller abort and closes a late successful GET body', async () => {
    const client = createHardenedS3Client(base);
    const controller = new AbortController();
    const body = Readable.from([Buffer.from('late')]);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    try {
        vi.spyOn(client.config.requestHandler, 'handle').mockImplementation(async () => {
            started.resolve();
            await finish.promise;
            return { response: { statusCode: 200, headers: {}, body } };
        });
        const settled = vi.fn();
        client.send(new GetObjectCommand({ Bucket: 'bucket', Key: 'k' }), { abortSignal: controller.signal }, settled);
        await started.promise;
        controller.abort();
        await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(controller.signal.reason));
        finish.resolve();
        await vi.waitFor(() => expect(body.destroyed).toBe(true));
        expect(settled).toHaveBeenCalledTimes(1);
    } finally {
        finish.resolve();
        client.destroy();
    }
});

describe('hardened transport over loopback', () => {
    // Smithy's lazy HTTP agent provider is awaited per request; without an
    // explicit agent, a cold burst creates one agent (and socket set) per request.
    it('shares one keep-alive HTTP agent across a cold 50-request burst', async () => {
        const server = createServer(handler);
        let connections = 0;
        server.on('connection', () => { connections++; });
        const port = await listen(server);
        const client = createHardenedS3Client({ ...base, endpoint: `http://127.0.0.1:${port}` });
        try {
            await waves(client, 50);
            // The second wave reuses every socket from the first.
            expect(connections).toBeLessThanOrEqual(50);
        } finally {
            client.destroy();
            await close(server);
        }
    });

    const openssl = (() => {
        try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
    })();
    it.skipIf(!openssl)('reuses TLS connections through the explicit HTTPS agent', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'or3-s3-tls-'));
        const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        let server: Server | undefined;
        let client: S3Client | undefined;
        try {
            execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
                '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'), '-days', '1',
                '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
            server = createTlsServer({
                key: readFileSync(join(directory, 'key.pem')), cert: readFileSync(join(directory, 'cert.pem')),
            }, handler) as unknown as Server;
            let handshakes = 0;
            server.on('secureConnection', () => { handshakes++; });
            const port = await listen(server);
            // Test-only trust of the ephemeral self-signed certificate.
            process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
            vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
            client = createHardenedS3Client({ ...base, endpoint: `https://127.0.0.1:${port}` });
            await waves(client, 20);
            expect(handshakes).toBeLessThanOrEqual(20);
        } finally {
            if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
            else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
            client?.destroy();
            if (server) await close(server);
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('destroys owned agents so no keep-alive sockets remain', async () => {
        const server = createServer(handler);
        const port = await listen(server);
        const client = createHardenedS3Client({ ...base, endpoint: `http://127.0.0.1:${port}` });
        const open = () => new Promise<number>((resolve, reject) =>
            server.getConnections((error, value) => error ? reject(error) : resolve(value)));
        try {
            await client.send(new HeadObjectCommand({ Bucket: 'bucket', Key: 'k' }));
            expect(await open()).toBe(1);
            client.destroy();
            await vi.waitFor(async () => { expect(await open()).toBe(0); });
        } finally {
            await close(server);
        }
    });
});

// Failure: Smithy clears its request timeout when headers arrive, and the SDK
// parses XML bodies (errors, listings) inside send(). A host that stalls such a
// body held the socket and the caller for over a minute.
describe('response body resource guards', () => {
    const XML = { 'content-type': 'application/xml', 'content-length': '500' };
    let server: Server;
    let requests: string[];
    let respond: (req: IncomingMessage, res: ServerResponse, attempt: number) => void;
    let port: number;
    let client: S3Client | undefined;
    const connections = () => new Promise<number>((resolve, reject) =>
        server.getConnections((error, value) => error ? reject(error) : resolve(value)));
    const transport = (overrides: Partial<S3TransportConfig> = {}) => {
        client = createHardenedS3Client({ ...base, endpoint: `http://127.0.0.1:${port}`, ...overrides });
        return client;
    };

    beforeEach(async () => {
        requests = [];
        server = createServer((req, res) => {
            requests.push(`${req.method} ${req.url}`);
            req.resume();
            respond(req, res, requests.length);
        });
        port = await listen(server);
    });

    afterEach(async () => {
        client?.destroy();
        client = undefined;
        await close(server);
    });

    async function withoutStrayErrors<T>(run: () => Promise<T>): Promise<T> {
        const stray: unknown[] = [];
        const record = (error: unknown) => { stray.push(error); };
        process.on('uncaughtException', record);
        process.on('unhandledRejection', record);
        try {
            const result = await run();
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(stray).toEqual([]);
            return result;
        } finally {
            process.off('uncaughtException', record);
            process.off('unhandledRejection', record);
        }
    }

    it.each([
        ['a successful listing', 200, S3_XML_RESPONSE_MAX_BYTES,
            () => new ListObjectsV2Command({ Bucket: 'bucket', Prefix: 'ws1/' })],
        ['an error document', 503, S3_ERROR_RESPONSE_MAX_BYTES,
            () => new GetObjectCommand({ Bucket: 'bucket', Key: 'k' })],
    ])('rejects an oversized declared body for %s before reading it', async (_label, status, limit, command) => {
        respond = (_req, res) => {
            res.writeHead(status, { 'content-type': 'application/xml', 'content-length': String(limit + 1) });
            res.flushHeaders();
        };
        const error = await transport({ maxAttempts: 1 }).send(command() as never).then(() => undefined, (value: unknown) => value);
        expect(error).toMatchObject({ name: 'S3ResponseLimitError', code: 'ERR_S3_RESPONSE_TOO_LARGE' });
        await vi.waitFor(async () => { expect(await connections()).toBe(0); });
    });

    it('rejects a fast chunked listing once raw bytes cross the limit', async () => {
        respond = (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/xml' });
            res.end(`<ListBucketResult><Name>${'a'.repeat(S3_XML_RESPONSE_MAX_BYTES)}</Name></ListBucketResult>`);
        };
        const error = await transport({ maxAttempts: 1 }).send(
            new ListObjectsV2Command({ Bucket: 'bucket', Prefix: 'ws1/' }),
        ).then(() => undefined, (value: unknown) => value);
        expect(error).toMatchObject({ name: 'S3ResponseLimitError', code: 'ERR_S3_RESPONSE_TOO_LARGE' });
        await vi.waitFor(async () => { expect(await connections()).toBe(0); });
    });

    it('accepts a maximum-size listing with worst-case XML escaping', async () => {
        const contents = Array.from({ length: 1000 }, (_, index) => {
            const encodedKey = '&amp;'.repeat(1020) + String(index).padStart(4, '0');
            return `<Contents><Key>${encodedKey}</Key><Size>1</Size></Contents>`;
        }).join('');
        const xml = `<ListBucketResult><Name>bucket</Name><KeyCount>1000</KeyCount><MaxKeys>1000</MaxKeys>`
            + `<IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`;
        respond = (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/xml', 'content-length': String(Buffer.byteLength(xml)) }).end(xml);
        };
        const result = await transport({ maxAttempts: 1 }).send(
            new ListObjectsV2Command({ Bucket: 'bucket', Prefix: 'ws1/', MaxKeys: 1000 }),
        );
        expect(result.Contents).toHaveLength(1000);
        expect(result.Contents?.at(-1)?.Key).toHaveLength(1024);
    });

    it('preserves large object metadata in successful HEAD responses', async () => {
        const objectBytes = S3_XML_RESPONSE_MAX_BYTES + 1;
        respond = (_req, res) => {
            res.writeHead(200, { 'content-length': String(objectBytes), etag: '"large"' }).end();
        };
        const result = await transport({ maxAttempts: 1 }).send(
            new HeadObjectCommand({ Bucket: 'bucket', Key: 'large' }),
        );
        expect(result.ContentLength).toBe(objectBytes);
        expect(result.ETag).toBe('"large"');
    });

    it('aborts a continuously active error body at the whole-operation deadline', async () => {
        respond = (_req, res) => {
            res.writeHead(503, { 'content-type': 'application/xml' });
            res.write('<Error><Code>SlowDown');
            const timer = setInterval(() => res.write('x'), 25);
            res.once('close', () => clearInterval(timer));
        };
        const started = Date.now();
        const error = await withoutStrayErrors(() => transport({
            requestTimeoutMs: 100, operationTimeoutMs: 350, maxAttempts: 1,
        }).send(new GetObjectCommand({ Bucket: 'bucket', Key: 'k' })).then(() => undefined, (value: unknown) => value));
        expect(error).toBeInstanceOf(Error);
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(requests).toHaveLength(1);
        await vi.waitFor(async () => { expect(await connections()).toBe(0); });
    });

    it.each([
        ['a 503 XML error on GetObject', 503, () => new GetObjectCommand({ Bucket: 'bucket', Key: 'k' })],
        ['a 412 XML error on a conditional PutObject', 412,
            () => new PutObjectCommand({ Bucket: 'bucket', Key: 'k.meta.json', Body: '{}', IfNoneMatch: '*' })],
        ['a 200 XML ListObjectsV2 page', 200, () => new ListObjectsV2Command({ Bucket: 'bucket', Prefix: 'ws1/' })],
    ])('abandons %s that stalls mid-body and lets the SDK retry it', async (_label, status, command) => {
        respond = (_req, res) => {
            res.writeHead(status, XML);
            res.write(status === 200 ? '<?xml version="1.0"?><ListBucketResult><Name>' : '<?xml version="1.0"?><Error><Code>');
        };
        const s3 = transport({ requestTimeoutMs: 800, maxAttempts: 2 });
        const started = Date.now();
        const error = await withoutStrayErrors(() => s3.send(command() as never).then(() => undefined, (e: unknown) => e));
        expect(error).toMatchObject({ name: 'TimeoutError', code: 'ETIMEDOUT', $metadata: { attempts: 2 } });
        // Error statuses keep their status, so 404/412 handling still applies.
        if (status >= 400) expect(error).toMatchObject({ $metadata: { httpStatusCode: status } });
        expect(requests).toHaveLength(2);
        expect(Date.now() - started).toBeLessThan(4_000);
        // Each stalled attempt destroyed its socket rather than parking it.
        await vi.waitFor(async () => { expect(await connections()).toBe(0); });
    });

    it('bounds a stalled XML error body at 5 s by default and recovers on retry', async () => {
        respond = (_req, res, attempt) => {
            if (attempt === 1) {
                res.writeHead(503, XML);
                res.write('<?xml version="1.0"?><Error><Code>SlowDown</Code>');
                return;
            }
            res.writeHead(200, { 'content-length': '3', etag: '"e"' }).end('abc');
        };
        const s3 = transport();
        const started = Date.now();
        const object = await s3.send(new GetObjectCommand({ Bucket: 'bucket', Key: 'k' }), { requestTimeout: 15_000 });
        expect(await object.Body!.transformToString()).toBe('abc');
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(4_900);
        expect(elapsed).toBeLessThan(8_000);
        expect(requests).toHaveLength(2);
    }, 15_000);

    it('never times out a slow but steady object body', async () => {
        respond = (_req, res) => {
            res.writeHead(200, { 'content-length': '10' });
            let sent = 0;
            const timer = setInterval(() => {
                res.write(String(sent++));
                if (sent === 10) { clearInterval(timer); res.end(); }
            }, 300);
        };
        const s3 = transport({ requestTimeoutMs: 800 });
        const object = await s3.send(new GetObjectCommand({ Bucket: 'bucket', Key: 'k' }));
        // Three seconds in total, never 800 ms between chunks.
        expect(await object.Body!.transformToString()).toBe('0123456789');
        expect(requests).toHaveLength(1);
    });

    it('does not count consumer backpressure as a stalled host', async () => {
        const size = 4 * 1024 * 1024;
        respond = (_req, res) => { res.writeHead(200, { 'content-length': String(size) }).end(Buffer.alloc(size, 7)); };
        const s3 = transport({ requestTimeoutMs: 500 });
        const object = await s3.send(new GetObjectCommand({ Bucket: 'bucket', Key: 'k' }));
        const body = object.Body as unknown as Readable;
        // The watchdog must not switch the body into flowing mode (data loss).
        expect(body.readableFlowing).toBe(null);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(body.destroyed).toBe(false);
        expect((await object.Body!.transformToByteArray()).byteLength).toBe(size);
    });

    const checksum = createHash('sha256').update('0123456789').digest('base64');
    it.each([false, true])('releases a stalled unread body (checksum wrapper: %s)', async (checksummed) => {
        respond = (_req, res) => {
            res.writeHead(200, { 'content-length': '10', ...(checksummed ? { 'x-amz-checksum-sha256': checksum } : {}) });
            res.flushHeaders();
        };
        const s3 = transport({ requestTimeoutMs: 500 });
        const body = await withoutStrayErrors(async () => {
            const object = await s3.send(new GetObjectCommand({ Bucket: 'bucket', Key: 'k', ChecksumMode: 'ENABLED' }));
            const stream = object.Body as unknown as Readable;
            await vi.waitFor(() => { expect(stream.destroyed).toBe(true); }, { timeout: 3_000 });
            return stream;
        });
        expect(body.errored).toMatchObject({ name: 'TimeoutError', code: 'ETIMEDOUT' });
        await vi.waitFor(async () => { expect(await connections()).toBe(0); });
    });

    it('closes the socket when discarding a checksummed GET before the body completes', async () => {
        respond = (_req, res) => {
            res.writeHead(200, { 'content-length': '10', 'x-amz-checksum-sha256': checksum });
            res.write('012');
        };
        const s3 = transport();
        const object = await s3.send(new GetObjectCommand({ Bucket: 'bucket', Key: 'k', ChecksumMode: 'ENABLED' }));
        discardBody(object.Body);
        await vi.waitFor(async () => { expect(await connections()).toBe(0); });
    });

    it('propagates checksum failures to a web stream reader', async () => {
        respond = (_req, res) => {
            res.writeHead(200, { 'content-length': '10', 'x-amz-checksum-sha256': checksum }).end('012345678X');
        };
        const object = await transport().send(new GetObjectCommand({ Bucket: 'bucket', Key: 'k', ChecksumMode: 'ENABLED' }));
        await expect(new Response(object.Body!.transformToWebStream()).text()).rejects.toThrow(/checksum mismatch/i);
    });
});

describe('safe diagnostics', () => {
    it('logs only structured identifiers, never messages, URLs or credentials', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const error = Object.assign(new Error(`https://bucket/key?X-Amz-Signature=abc ${SECRET}`), {
            name: 'AccessDenied', $metadata: { httpStatusCode: 403, requestId: 'REQ123', attempts: 1 },
        });
        logS3Diagnostic('warn', 'example', { workspaceId: 'ws1', hash: hashPrefix(`sha256:${'a'.repeat(64)}`) }, error);
        const line = String(warn.mock.calls[0]?.[0]);
        expect(line).toContain('"errorName":"AccessDenied"');
        expect(line).toContain('"httpStatusCode":403');
        expect(line).toContain('"hash":"sha256:aaaaaaaaaaaa"');
        expect(line).not.toContain(SECRET);
        expect(line).not.toContain('X-Amz-Signature');
        expect(describeS3Error({ name: 'has spaces and https://x', code: 'ECONNRESET' })).toEqual({ errorCode: 'ECONNRESET' });
    });
});
