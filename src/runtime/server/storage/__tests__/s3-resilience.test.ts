import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { H3Event } from 'h3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { S3StorageGatewayAdapter } from '../s3-storage-gateway-adapter';
import { S3Client } from '@aws-sdk/client-s3';
import { S3GenerationStore } from '../s3-generations';
import { createHardenedS3Client } from '../s3-client';
import { observeS3StorageUsage } from '../s3-storage-usage';

// Real SDK + HTTP boundary: the Smithy request timeout stops at response
// headers, so only a socket-level fixture proves body stalls stay bounded and
// slow-but-healthy object reads are not killed by the metadata timeout.
vi.mock('~~/server/auth/session', () => ({ resolveSessionContext: async () => ({ authenticated: true, user: { id: 'alice' } }) }));
vi.mock('~~/server/auth/can', () => ({ requireCan: vi.fn() }));

type Handler = (req: IncomingMessage, res: ServerResponse, path: string) => void | Promise<void>;
const HASH = `sha256:${'a'.repeat(64)}`;
const KEY = `ws1/${HASH}`;
const CHECKSUM = Buffer.from('a'.repeat(64), 'hex').toString('base64');

let server: ReturnType<typeof createServer>;
let endpoint: string;
let handler: Handler;
let requests: string[];

beforeEach(async () => {
    requests = [];
    server = createServer(async (req, res) => {
        const path = decodeURIComponent((req.url ?? '').split('?')[0]!.replace(/^\/bucket\//, ''));
        requests.push(`${req.method} ${path}`);
        await handler(req, res, path);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

function adapter(deps: ConstructorParameters<typeof S3StorageGatewayAdapter>[1] = {}) {
    return new S3StorageGatewayAdapter({
        endpoint, region: 'us-east-1', bucket: 'bucket', accessKeyId: 'test', secretAccessKey: 'test',
        forcePathStyle: true, keyPrefix: '', urlTtlSeconds: 900, requireChecksum: true,
    }, { streamIdleTimeoutMs: 300, getSyncGateway: () => undefined, ...deps });
}

function stallBody(res: ServerResponse, headers: Record<string, string>, partial: string) {
    res.writeHead(200, headers);
    res.write(partial);
    // Never end: the socket stays open with no further bytes.
}

function notFound(res: ServerResponse) {
    res.writeHead(404, { 'content-type': 'application/xml' })
        .end('<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>missing</Message></Error>');
}

async function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([promise, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Exceeded ${ms} ms bound`)), ms);
        })]);
    } finally { clearTimeout(timer); }
}

describe('real SDK transport bounds', () => {
    it('reads a chat attachment whose first byte arrives after the 5 s metadata timeout', async () => {
        handler = async (req, res) => {
            if (req.method === 'HEAD') {
                res.writeHead(200, { etag: '"e1"', 'x-amz-version-id': 'v1', 'content-length': '3' }).end();
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, 6_000));
            res.writeHead(200, { 'content-length': '3', etag: '"e1"' }).end('abc');
        };
        const response = await adapter().readChatAttachment({} as H3Event, { workspaceId: 'ws1', hash: HASH, storageId: KEY });
        expect(await response.text()).toBe('abc');
        // One GET: no premature timeout and retry of the body request.
        expect(requests.filter((entry) => entry.startsWith('GET '))).toHaveLength(1);
    }, 20_000);

    it.each([0, 1])('checks the final listing page against its reported KeyCount of %i', async keyCount => {
        handler = (req, res) => {
            const second = new URL(req.url!, endpoint).searchParams.get('continuation-token') === 'next';
            const page = second
                ? `<IsTruncated>false</IsTruncated><KeyCount>${keyCount}</KeyCount>`
                : `<IsTruncated>true</IsTruncated><NextContinuationToken>next</NextContinuationToken>
                   <KeyCount>1</KeyCount><Contents><Key>${KEY}</Key><Size>3</Size></Contents>`;
            res.writeHead(200, { 'content-type': 'application/xml' }).end(`<ListBucketResult>${page}</ListBucketResult>`);
        };
        const storage = adapter();
        try {
            const result = await storage.observeUsage({} as H3Event, 'ws1');
            expect(requests).toHaveLength(2);
            expect(result.objectStore).toMatchObject({ complete: keyCount === 0, scannedObjects: 1, objectBytes: 3 });
            if (keyCount) expect(result.warnings).toContain('object_listing_unavailable_or_malformed');
        } finally { storage.destroy(); }
    });

    it('issues presign-download HEADs in parallel', async () => {
        const waiting: Array<() => void> = [];
        handler = (_req, res, path) => {
            const respond = () => res.writeHead(200, {
                'content-length': '3', 'x-amz-checksum-sha256': CHECKSUM, etag: '"e"',
            }).end();
            waiting.push(respond);
            // Answer only once both requests are in flight at the same time.
            if (waiting.length === 2) waiting.splice(0).forEach((fn) => fn());
            void path;
        };
        const result = await bounded(adapter().presignDownload({} as H3Event, {
            workspaceId: 'ws1', hash: HASH, verifyContent: true,
        }), 4_000);
        expect(result.verifiedContent).toEqual({ hash: HASH, sizeBytes: 3 });
        expect(requests.sort()).toEqual([`HEAD ${KEY}`, `HEAD ${KEY}.meta.json`]);
    });

    describe('legacy commit verification', () => {
        const bytes = Buffer.from('abc');
        const md5 = `md5:${createHash('md5').update(bytes).digest('hex')}`;
        const input = {
            workspace_id: 'ws1', intent_id: 'intent-1', hash: md5, storage_id: `ws1/${md5}`, storage_provider_id: 's3',
            mime_type: 'text/plain', size_bytes: 3, name: 'a.txt', kind: 'file',
        };
        const headHeaders = {
            'content-length': '3', 'content-type': 'text/plain', etag: '"etag-1"',
            'x-amz-meta-or3-workspace': 'ws1', 'x-amz-meta-or3-hash': md5, 'x-amz-meta-or3-intent': 'intent-1',
            'x-amz-meta-or3-intent-expires': String(Date.now() + 60_000),
        };

        it('abandons a GET body that stalls mid-stream and reports a retryable 502', async () => {
            handler = (req, res) => {
                if (req.method === 'HEAD') res.writeHead(200, headHeaders).end();
                else stallBody(res, { 'content-length': '3', etag: '"etag-1"' }, 'a');
            };
            const started = Date.now();
            await expect(bounded(adapter().commit({} as H3Event, input), 5_000))
                .rejects.toMatchObject({ statusCode: 502, statusMessage: 'S3 legacy verification failed' });
            expect(Date.now() - started).toBeLessThan(3_000);
            expect(requests.some((entry) => entry.startsWith('PUT '))).toBe(false);
        });

        it.each([
            [412, 'PreconditionFailed', 503, 'Uploaded object changed during verification'],
            [404, 'NoSuchKey', 404, 'Uploaded file not found'],
            [404, 'NoSuchBucket', 502, 'S3 legacy verification failed'],
        ])('maps an S3 %i %s during the pinned GET', async (code, name, statusCode, statusMessage) => {
            let ifMatch: string | undefined;
            handler = (req, res) => {
                if (req.method === 'HEAD') { res.writeHead(200, headHeaders).end(); return; }
                ifMatch = req.headers['if-match'] as string | undefined;
                res.writeHead(code, { 'content-type': 'application/xml' })
                    .end(`<?xml version="1.0"?><Error><Code>${name}</Code><Message>x</Message></Error>`);
            };
            await expect(bounded(adapter().commit({} as H3Event, input), 5_000)).rejects.toMatchObject({ statusCode, statusMessage });
            expect(ifMatch).toBe('"etag-1"');
        });
    });

    it('abandons a stalled commit-marker replay body', async () => {
        handler = (req, res, path) => {
            if (req.method === 'HEAD') {
                res.writeHead(200, {
                    'content-length': '3', 'content-type': 'image/png', 'x-amz-checksum-sha256': CHECKSUM,
                    'x-amz-meta-or3-workspace': 'ws1', 'x-amz-meta-or3-hash': HASH, 'x-amz-meta-or3-intent': 'intent-1',
                    'x-amz-meta-or3-intent-expires': String(Date.now() + 60_000),
                }).end();
            } else if (req.method === 'PUT') {
                req.resume();
                res.writeHead(412, { 'content-type': 'application/xml' })
                    .end('<?xml version="1.0"?><Error><Code>PreconditionFailed</Code><Message>x</Message></Error>');
            } else if (path.endsWith('.meta.json')) {
                stallBody(res, { 'content-type': 'application/json', 'content-length': '200' }, '{"workspace_id":');
            }
        };
        await expect(bounded(adapter().commit({} as H3Event, {
            workspace_id: 'ws1', intent_id: 'intent-1', hash: HASH, storage_id: KEY, storage_provider_id: 's3',
            mime_type: 'image/png', size_bytes: 3, name: 'a.png', kind: 'image',
        }), 5_000)).rejects.toMatchObject({ statusCode: 502, statusMessage: 'S3 commit marker verification failed' });
    });

    it('returns 503 when a conditional marker conflict finds no marker', async () => {
        handler = (req, res) => {
            if (req.method === 'HEAD') {
                res.writeHead(200, {
                    'content-length': '3', 'content-type': 'image/png', 'x-amz-checksum-sha256': CHECKSUM,
                    'x-amz-meta-or3-workspace': 'ws1', 'x-amz-meta-or3-hash': HASH, 'x-amz-meta-or3-intent': 'intent-1',
                    'x-amz-meta-or3-intent-expires': String(Date.now() + 60_000),
                }).end();
            } else if (req.method === 'PUT') {
                req.resume();
                res.writeHead(409, { 'content-type': 'application/xml' })
                    .end('<?xml version="1.0"?><Error><Code>ConditionalRequestConflict</Code><Message>x</Message></Error>');
            } else notFound(res);
        };
        await expect(bounded(adapter().commit({} as H3Event, {
            workspace_id: 'ws1', intent_id: 'intent-1', hash: HASH, storage_id: KEY, storage_provider_id: 's3',
            mime_type: 'image/png', size_bytes: 3, name: 'a.png', kind: 'image',
        }), 8_000)).rejects.toMatchObject({ statusCode: 503, statusMessage: 'S3 commit marker temporarily unavailable' });
    });

    it('releases a chat GET when the SDK cannot convert its body to a Web stream', async () => {
        handler = (req, res) => {
            if (req.method === 'HEAD') res.writeHead(200, { etag: '"e1"' }).end();
            else stallBody(res, { 'content-length': '100' }, 'partial');
        };
        const client = createHardenedS3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, accessKeyId: 't', secretAccessKey: 't' });
        let body: Readable | undefined;
        client.middlewareStack.add(next => async args => {
            const result = await next(args);
            const stream = (result.output as { Body?: unknown }).Body;
            // The SDK rejects transformToWebStream() once a caller has paused the body.
            if (stream instanceof Readable) body = stream.pause();
            return result;
        }, { step: 'initialize', name: 'pauseGetBody' });
        try {
            await expect(adapter({ client }).readChatAttachment({} as H3Event, {
                workspaceId: 'ws1', hash: HASH, storageId: KEY,
            })).rejects.toMatchObject({ statusCode: 502 });
            expect(body?.destroyed).toBe(true);
        } finally { client.destroy(); }
    });

    it('abandons a stalled template media body', async () => {
        handler = (_req, res) => stallBody(res, { 'content-length': '100', 'content-type': 'image/webp' }, 'RIFF');
        await expect(bounded(adapter().templateMedia.read(randomUUID()), 5_000)).rejects.toThrow('S3 response body stalled');
    });

    it('does not return a partial S3 response as a complete template image', async () => {
        handler = (_req, res) => {
            res.writeHead(206, { 'content-length': '4', 'content-range': 'bytes 0-3/100' }).end('RIFF');
        };
        const storage = adapter();
        try {
            await expect(storage.templateMedia.read(randomUUID())).rejects.toThrow('Partial template image response');
        } finally { storage.destroy(); }
    });

    it('sends template uploads with a signed length and SHA-256 checksum', async () => {
        let received: { length?: string; checksum?: string; body?: Buffer } = {};
        handler = async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            received = { length: req.headers['content-length'], checksum: req.headers['x-amz-checksum-sha256'] as string, body: Buffer.concat(chunks) };
            res.writeHead(200, { etag: '"e"' }).end();
        };
        const bytes = new TextEncoder().encode('RIFF....WEBP');
        await adapter().templateMedia.put(bytes, 'image/webp');
        expect(received.length).toBe(String(bytes.byteLength));
        expect(received.checksum).toBe(createHash('sha256').update(bytes).digest('base64'));
        expect(received.body?.toString()).toBe('RIFF....WEBP');
    });

    it('abandons a stalled generation receipt body', async () => {
        handler = (_req, res) => stallBody(res, { 'content-type': 'application/json', 'content-length': '100' }, '{');
        const client = createHardenedS3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, accessKeyId: 't', secretAccessKey: 't' });
        try {
            const store = new S3GenerationStore({ client, bucket: 'bucket', namespaceId: randomUUID(), enabled: true, streamIdleTimeoutMs: 300 });
            await expect(bounded(store.inspectAllocation({
                workspaceId: 'ws1', generationId: randomUUID(), hash: HASH, sizeBytes: 3, mimeType: 'image/png',
            }), 5_000)).rejects.toMatchObject({ code: 'ERR_S3_STREAM_IDLE_TIMEOUT' });
        } finally { client.destroy(); }
    });

    it('verifies a generation payload whose first byte arrives after the 5 s metadata timeout', async () => {
        const client = createHardenedS3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, accessKeyId: 't', secretAccessKey: 't' });
        const namespaceId = randomUUID();
        const bytes = Buffer.from('payload');
        const spec = {
            workspaceId: 'ws1', generationId: randomUUID(), hash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
            sizeBytes: bytes.length, mimeType: 'image/png',
        };
        const store = new S3GenerationStore({ client, bucket: 'bucket', namespaceId, enabled: true });
        const storageId = store.storageId(spec);
        const objects = new Map<string, Buffer>([[`${storageId}.ready.json`, Buffer.from(JSON.stringify({
            ...spec, namespaceId, storageId, readyReceiptId: randomUUID(),
        }))]]);
        handler = async (req, res, path) => {
            if (req.method === 'GET' && req.url?.includes('versioning')) {
                res.writeHead(200, { 'content-type': 'application/xml' })
                    .end('<?xml version="1.0"?><VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>');
            } else if (req.method === 'PUT') {
                const chunks: Buffer[] = [];
                for await (const chunk of req) chunks.push(Buffer.from(chunk));
                if (objects.has(path)) {
                    res.writeHead(412, { 'content-type': 'application/xml' })
                        .end('<?xml version="1.0"?><Error><Code>PreconditionFailed</Code><Message>x</Message></Error>');
                    return;
                }
                objects.set(path, Buffer.concat(chunks));
                res.writeHead(200, { 'x-amz-version-id': 'r1' }).end();
            } else if (req.method === 'HEAD' && path === storageId) {
                res.writeHead(200, {
                    'content-length': String(bytes.length), 'content-type': 'image/png', 'x-amz-version-id': 'v1',
                    'x-amz-meta-or3-kind': 'payload', 'x-amz-meta-or3-namespace': namespaceId,
                    'x-amz-meta-or3-generation': spec.generationId, 'x-amz-meta-or3-hash': spec.hash, 'x-amz-meta-or3-workspace': 'ws1',
                }).end();
            } else if (req.method === 'GET' && path === storageId) {
                await new Promise((resolve) => setTimeout(resolve, 6_000));
                res.writeHead(200, { 'content-length': String(bytes.length), 'x-amz-version-id': 'v1' }).end(bytes);
            } else if (req.method === 'GET' && objects.has(path)) {
                const body = objects.get(path)!;
                res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) }).end(body);
            } else notFound(res);
        };
        try {
            await expect(store.verifyPublication(spec)).resolves.toMatchObject({ versionId: 'v1', storageId });
            // One payload GET: no premature timeout and retry of the body request.
            expect(requests.filter((entry) => entry === `GET ${storageId}`)).toHaveLength(1);
        } finally { client.destroy(); }
    }, 20_000);
});

// An injected client may have no request timeout at all; the SDK parses XML
// bodies inside send(), where no caller watchdog runs. Operation deadlines
// must still end the call. (The operation deadlines are shortened for the test.)
describe('operation deadlines on a client without timeouts', () => {
    let client: S3Client;

    beforeEach(() => {
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === 20_000 || ms === 30_000 ? 300 : ms));
        client = new S3Client({
            endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: 't', secretAccessKey: 't' },
        });
    });

    afterEach(() => { client.destroy(); });

    it.each([KEY + '.meta.json', KEY])('ends a chat attachment read stalled on HEAD %s', async (stalledKey) => {
        handler = (_req, res, path) => {
            if (path !== stalledKey) res.writeHead(200, { etag: '"e1"' }).end();
        };
        await expect(bounded(adapter({ client }).readChatAttachment({} as H3Event, {
            workspaceId: 'ws1', hash: HASH, storageId: KEY,
        }), 2_000)).rejects.toMatchObject({ statusCode: 502 });
        expect(requests.at(-1)).toBe(`HEAD ${stalledKey}`);
    });

    it('ends a listing page whose XML body stalls', async () => {
        handler = (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/xml', 'content-length': '500' });
            res.write('<?xml version="1.0"?><ListBucketResult><Name>bucket</Name>');
        };
        const started = Date.now();
        const result = await bounded(observeS3StorageUsage({} as H3Event, 'ws1', { bucket: 'bucket', keyPrefix: '' }, client, undefined), 5_000);
        expect(result.warnings).toContain('object_listing_unavailable_or_malformed');
        expect(result.objectStore.complete).toBe(false);
        expect(Date.now() - started).toBeLessThan(3_000);
    });

    it('ends a commit-marker write whose 412 XML body stalls', async () => {
        handler = (req, res) => {
            if (req.method === 'HEAD') {
                res.writeHead(200, {
                    'content-length': '3', 'content-type': 'image/png', 'x-amz-checksum-sha256': CHECKSUM,
                    'x-amz-meta-or3-workspace': 'ws1', 'x-amz-meta-or3-hash': HASH, 'x-amz-meta-or3-intent': 'intent-1',
                    'x-amz-meta-or3-intent-expires': String(Date.now() + 60_000),
                }).end();
            } else if (req.method === 'PUT') {
                req.resume();
                res.writeHead(412, { 'content-type': 'application/xml', 'content-length': '500' });
                res.write('<?xml version="1.0"?><Error><Code>');
            } else notFound(res);
        };
        const started = Date.now();
        const error = await bounded(adapter({ client }).commit({} as H3Event, {
            workspace_id: 'ws1', intent_id: 'intent-1', hash: HASH, storage_id: KEY, storage_provider_id: 's3',
            mime_type: 'image/png', size_bytes: 3, name: 'a.png', kind: 'image',
        }), 5_000).catch((e: unknown) => e);
        expect((error as { statusCode?: number }).statusCode).toBeGreaterThanOrEqual(500);
        expect(Date.now() - started).toBeLessThan(3_000);
    });
});
