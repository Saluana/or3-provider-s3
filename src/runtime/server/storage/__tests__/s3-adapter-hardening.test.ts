import { createHash } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import type { H3Event } from 'h3';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { S3StorageGatewayAdapter, createS3StorageGatewayAdapter } from '../s3-storage-gateway-adapter';
import { createHardenedS3Client, destroyPooledS3Clients } from '../s3-client';

const HASH = `sha256:${'a'.repeat(64)}`;
const CHECKSUM = Buffer.from('a'.repeat(64), 'hex').toString('base64');
const KEY = `ws1/${HASH}`;
const MARKER = `${KEY}.meta.json`;
const SECRET = 'sk-never-logged';

const requireCan = vi.hoisted(() => vi.fn());
vi.mock('~~/server/auth/session', () => ({ resolveSessionContext: async () => ({ authenticated: true, user: { id: 'alice' } }) }));
vi.mock('~~/server/auth/can', () => ({ requireCan }));
const signedUrlMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => 'https://signed.example'));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: signedUrlMock }));

type Send = ReturnType<typeof vi.fn<(command: unknown, options?: unknown) => Promise<unknown>>>;
const config = {
    region: 'us-east-1', bucket: 'bucket', accessKeyId: 'ak', secretAccessKey: SECRET,
    forcePathStyle: false, keyPrefix: '', urlTtlSeconds: 900, requireChecksum: true,
};
const notFound = (name = 'NotFound') => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 404 } });
const status = (code: number, name = `Http${code}`) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: code } });

function adapter(send: Send, deps: Partial<NonNullable<ConstructorParameters<typeof S3StorageGatewayAdapter>[1]>> = {}) {
    return new S3StorageGatewayAdapter(config, {
        client: { send } as unknown as Pick<S3Client, 'send'>, now: () => 1_000_000, randomId: () => 'intent-1',
        getSyncGateway: () => undefined, streamIdleTimeoutMs: 50, ...deps,
    });
}

function head(overrides: Record<string, unknown> = {}) {
    return {
        ContentLength: 3, ContentType: 'image/png', ChecksumSHA256: CHECKSUM, ETag: '"etag"',
        Metadata: { 'or3-workspace': 'ws1', 'or3-hash': HASH, 'or3-intent': 'intent-1', 'or3-intent-expires': '1000001' },
        ...overrides,
    };
}

function commitInput(overrides: Record<string, unknown> = {}) {
    return {
        workspace_id: 'ws1', intent_id: 'intent-1', hash: HASH, storage_id: KEY, storage_provider_id: 's3',
        mime_type: 'image/png', size_bytes: 3, name: 'a.png', kind: 'image', ...overrides,
    };
}

function markerBody(overrides: Record<string, unknown> = {}) {
    return JSON.stringify({ workspace_id: 'ws1', hash: HASH, storage_id: KEY, size_bytes: 3, mime_type: 'image/png', ...overrides });
}

function stalled(first = 'partial') {
    const stream = new PassThrough();
    stream.write(first);
    return stream;
}

let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
    signedUrlMock.mockClear();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
    vi.restoreAllMocks();
    destroyPooledS3Clients();
});

function logged(): string {
    return [...warn.mock.calls, ...error.mock.calls].map(call => call.map(String).join(' ')).join('\n');
}

describe('presignDownload verification', () => {
    it('escapes filename punctuation reserved by the extended disposition parameter', async () => {
        const send: Send = vi.fn(async () => ({}));
        await adapter(send).presignDownload({} as H3Event, { workspaceId: 'ws1', hash: HASH, filename: "Sam's (draft)*.txt" });
        const command = signedUrlMock.mock.calls.at(-1)![1] as GetObjectCommand;
        expect(command.input.ResponseContentDisposition).toBe("attachment; filename*=UTF-8''Sam%27s%20%28draft%29%2A.txt");
    });

    it('issues marker and blob HEADs concurrently', async () => {
        const pending: Array<() => void> = [];
        const send: Send = vi.fn((command: unknown) => new Promise(resolve => {
            pending.push(() => resolve(command instanceof HeadObjectCommand ? head() : {}));
        }));
        const result = adapter(send).presignDownload({} as H3Event, { workspaceId: 'ws1', hash: HASH });
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
        expect(send.mock.calls.map(([command]) => (command as HeadObjectCommand).input.Key)).toEqual([MARKER, KEY]);
        pending.forEach(resolve => resolve());
        await expect(result).resolves.toMatchObject({ storageId: KEY });
    });

    it.each([
        ['marker missing', notFound(), head(), 404, false],
        ['marker missing beats blob failure', notFound(), status(503), 404, false],
        ['marker failure', status(403, 'AccessDenied'), head(), 502, true],
        ['marker failure beats blob missing', status(500), notFound(), 502, true],
        ['blob missing behind committed marker', {}, notFound(), 404, true],
        ['blob failure', {}, status(503, 'SlowDown'), 502, true],
    ] as const)('%s', async (_label, marker, blob, expected, logs) => {
        const send: Send = vi.fn(async (command: unknown) => {
            const value = (command as HeadObjectCommand).input.Key === MARKER ? marker : blob;
            if (value instanceof Error) throw value;
            return value;
        });
        await expect(adapter(send).presignDownload({} as H3Event, { workspaceId: 'ws1', hash: HASH }))
            .rejects.toMatchObject({ statusCode: expected });
        expect(signedUrlMock).not.toHaveBeenCalled();
        expect(Boolean(logged())).toBe(logs);
        expect(logged()).not.toContain(SECRET);
        expect(logged()).not.toContain('https://');
        if (_label.startsWith('blob missing')) expect(logged()).toContain('committed_marker_without_blob');
    });

    it.each([
        ['surrogate pair at the cut', `${'a'.repeat(179)}😀😀.png`, `${'a'.repeat(179)}😀`],
        ['lone high surrogate', 'bad\uD83D.png', 'bad.png'],
        ['lone low surrogate', '\uDE00name.pdf', 'name.pdf'],
        ['only a lone surrogate', '\uD800', 'download'],
    ])('never throws URIError for %s', async (_label, filename, expected) => {
        const send: Send = vi.fn(async () => ({}));
        await expect(adapter(send).presignDownload({} as H3Event, { workspaceId: 'ws1', hash: HASH, filename }))
            .resolves.toMatchObject({ method: 'GET' });
        const command = signedUrlMock.mock.calls.at(-1)![1] as GetObjectCommand;
        expect(command.input.ResponseContentDisposition).toBe(`attachment; filename*=UTF-8''${encodeURIComponent(expected)}`);
        expect(command.input.VersionId).toBeUndefined();
    });
});

describe('presignUpload input validation', () => {
    it.each(['', '   ', 'image/png\r\nx-amz-acl: public-read', 'image/\u0000png', `image/${'x'.repeat(250)}`, 'image/pñg'])(
        'rejects MIME %j before reserving quota', async (mimeType) => {
            const reserveUploadIntent = vi.fn();
            const send: Send = vi.fn();
            await expect(adapter(send, { getSyncGateway: () => ({ reserveUploadIntent, consumeUploadIntent: vi.fn() }) })
                .presignUpload({} as H3Event, { workspaceId: 'ws1', hash: HASH, mimeType, sizeBytes: 3 }))
                .rejects.toMatchObject({ statusCode: 400, statusMessage: 'Invalid mime_type' });
            expect(reserveUploadIntent).not.toHaveBeenCalled();
            expect(signedUrlMock).not.toHaveBeenCalled();
        });

    // A same-length MD5 collision sent to a replayed or second URL would swap
    // committed bytes. Restores still need MD5, so its PUT may only create.
    it.each([`md5:${'a'.repeat(32)}`, `MD5:${'A'.repeat(32)}`, 'A'.repeat(32)])(
        'signs legacy upload %s as create-only', async (hash) => {
            const actual = await vi.importActual<typeof import('@aws-sdk/s3-request-presigner')>('@aws-sdk/s3-request-presigner');
            signedUrlMock.mockImplementationOnce((async (_client: unknown, ...rest: [never, never]) => actual.getSignedUrl(
                createHardenedS3Client(config) as never, ...rest)) as never);
            const result = await adapter(vi.fn()).presignUpload({} as H3Event, { workspaceId: 'ws1', hash, mimeType: 'image/png', sizeBytes: 3 });
            expect(result.storageId).toBe(`ws1/md5:${'a'.repeat(32)}`);
            expect(result.headers).toMatchObject({ 'If-None-Match': '*', 'Content-MD5': expect.any(String) });
            expect(new URL(result.url).searchParams.get('X-Amz-SignedHeaders')!.split(';'))
                .toEqual(expect.arrayContaining(['content-length', 'content-md5', 'if-none-match']));
        });

    it('keeps SHA-256 uploads replayable', async () => {
        const result = await adapter(vi.fn()).presignUpload({} as H3Event, { workspaceId: 'ws1', hash: HASH, mimeType: 'image/png', sizeBytes: 3 });
        expect(result.headers).not.toHaveProperty('If-None-Match');
    });

    it('rejects an overlong workspace before any work', async () => {
        await expect(adapter(vi.fn()).presignUpload({} as H3Event, {
            workspaceId: 'w'.repeat(257), hash: HASH, mimeType: 'image/png', sizeBytes: 3,
        })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('reports atomic quota from the injected sync gateway', () => {
        const sync = { capabilities: { atomicUploadQuota: 'retained-v1' as const } };
        expect(adapter(vi.fn(), { getSyncGateway: () => sync }).atomicUploadQuota).toBe('retained-v1');
        expect(adapter(vi.fn()).atomicUploadQuota).toBeUndefined();
    });
});

describe('legacy MD5 commit verification', () => {
    const bytes = Buffer.from('abc');
    const md5 = `md5:${createHash('md5').update(bytes).digest('hex')}`;
    const legacyKey = `ws1/${md5}`;
    const legacyHead = (overrides: Record<string, unknown> = {}) => head({
        ChecksumSHA256: undefined, Metadata: { 'or3-workspace': 'ws1', 'or3-hash': md5, 'or3-intent': 'intent-1', 'or3-intent-expires': '1000001' },
        ...overrides,
    });
    function legacy(get: (command: GetObjectCommand, options: unknown) => unknown, headValue = legacyHead()) {
        const send: Send = vi.fn(async (command: unknown, options?: unknown) => {
            if (command instanceof HeadObjectCommand) return headValue;
            if (command instanceof GetObjectCommand) {
                const value = get(command, options);
                if (value instanceof Error) throw value;
                return value;
            }
            return {};
        });
        return { send, commit: adapter(send).commit({} as H3Event, commitInput({ hash: md5, storage_id: legacyKey })) };
    }

    it('hashes the bytes pinned to the HEAD ETag with a body-sized header timeout', async () => {
        const { send, commit } = legacy(() => ({ Body: Readable.from([bytes]), ContentLength: 3 }));
        await expect(commit).resolves.toBeUndefined();
        const get = send.mock.calls.find(([command]) => command instanceof GetObjectCommand)!;
        expect((get[0] as GetObjectCommand).input.IfMatch).toBe('"etag"');
        expect(get[1]).toEqual({ requestTimeout: 15_000 });
    });

    it('fails closed without an ETag and never reads unpinned bytes', async () => {
        const { send, commit } = legacy(() => ({ Body: Readable.from([bytes]) }), legacyHead({ ETag: undefined }));
        await expect(commit).rejects.toMatchObject({ statusCode: 502, statusMessage: 'S3 legacy verification failed' });
        expect(send.mock.calls.some(([command]) => command instanceof GetObjectCommand)).toBe(false);
        expect(send.mock.calls.some(([command]) => command instanceof PutObjectCommand)).toBe(false);
    });

    it.each([
        ['missing object', () => notFound('NoSuchKey'), 404, 'Uploaded file not found'],
        ['object replaced after HEAD', () => status(412, 'PreconditionFailed'), 503, 'Uploaded object changed during verification'],
        ['transport failure', () => status(500, 'InternalError'), 502, 'S3 legacy verification failed'],
        ['body stalled mid-stream', () => ({ Body: stalled('a'), ContentLength: 3 }), 502, 'S3 legacy verification failed'],
        ['oversized body', () => ({ Body: Readable.from([Buffer.from('abcd')]) }), 400, 'Uploaded object checksum mismatch'],
        ['different declared length', () => ({ Body: stalled(), ContentLength: 4 }), 400, 'Uploaded object checksum mismatch'],
    ])('maps %s without leaking SDK errors', async (_label, get, statusCode, statusMessage) => {
        const { send, commit } = legacy(get);
        const failure = await commit.catch((e: unknown) => e);
        expect(failure).toMatchObject({ statusCode, statusMessage });
        expect(failure).not.toHaveProperty('$metadata');
        expect(send.mock.calls.some(([command]) => command instanceof PutObjectCommand)).toBe(false);
    });
});

describe('commit marker write and replay', () => {
    function commitWith(onPut: () => unknown, onGet: () => unknown, metadata?: Record<string, string>) {
        const consumeUploadIntent = vi.fn(async () => undefined);
        const send: Send = vi.fn(async (command: unknown) => {
            let value: unknown = {};
            if (command instanceof HeadObjectCommand) value = metadata ? head({ Metadata: metadata }) : head();
            else if (command instanceof PutObjectCommand) value = onPut();
            else if (command instanceof GetObjectCommand) value = onGet();
            if (value instanceof Error) throw value;
            return value;
        });
        const result = adapter(send, { getSyncGateway: () => ({ reserveUploadIntent: vi.fn(), consumeUploadIntent }) })
            .commit({} as H3Event, commitInput());
        return { send, consumeUploadIntent, result };
    }

    it('writes a length- and checksum-bound marker', async () => {
        const { send, result } = commitWith(() => ({}), () => ({}));
        await expect(result).resolves.toBeUndefined();
        const put = send.mock.calls.find(([command]) => command instanceof PutObjectCommand)![0] as PutObjectCommand;
        const payload = put.input.Body as string;
        expect(put.input).toMatchObject({
            Key: MARKER, IfNoneMatch: '*', ContentLength: Buffer.byteLength(payload),
            ChecksumSHA256: createHash('sha256').update(payload).digest('base64'),
        });
    });

    it('prevents an oversized MIME parameter from creating an unreadable marker', async () => {
        const send: Send = vi.fn(async () => head());
        const input = commitInput({ mime_type: 'image/png;param=' + 'a'.repeat(16 * 1024) });
        await expect(adapter(send).commit({} as H3Event, input)).rejects.toMatchObject({ statusCode: 400 });
        expect(send).not.toHaveBeenCalled();
    });

    it('replays a matching marker after a conditional conflict', async () => {
        const { send, result } = commitWith(() => status(412), () => ({ Body: Readable.from([markerBody()]) }));
        await expect(result).resolves.toBeUndefined();
        // Marker write and readback are each bounded across all SDK attempts.
        for (const type of [PutObjectCommand, GetObjectCommand]) {
            const [, options] = send.mock.calls.find(([command]) => command instanceof type)!;
            expect(options).toEqual({ abortSignal: expect.any(AbortSignal) });
        }
    });

    it('enforces the original marker deadline after an injected client returns headers', async () => {
        const controller = new AbortController();
        const body = Readable.from([markerBody()]);
        vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(new AbortController().signal).mockReturnValueOnce(controller.signal);
        const { result } = commitWith(() => status(412), () => {
            controller.abort(new Error('marker deadline'));
            return { Body: body };
        });
        await expect(result).rejects.toMatchObject({ statusCode: 502 });
        expect(body.destroyed).toBe(true);
    });

    it.each([409, 412])('returns retryable 503 when a %i conflict has no readable marker', async (code) => {
        const { result } = commitWith(() => status(code), () => notFound('NoSuchKey'));
        await expect(result).rejects.toMatchObject({ statusCode: 503, statusMessage: 'S3 commit marker temporarily unavailable' });
        expect(logged()).toContain('commit_marker_conflict_without_marker');
    });

    it.each([
        ['conflicting marker', () => ({ Body: Readable.from([markerBody({ workspace_id: 'other' })]) }), 409],
        ['malformed marker', () => ({ Body: Readable.from(['{']) }), 409],
        ['oversized marker header', () => ({ Body: stalled(), ContentLength: 16 * 1024 + 1 }), 409],
        ['oversized marker body', () => ({ Body: Readable.from([Buffer.alloc(16 * 1024 + 1, 32)]) }), 409],
        ['stalled marker body', () => ({ Body: stalled('{"workspace_id":') }), 502],
        ['marker read failure', () => status(500), 502],
    ])('rejects a %s after a conditional conflict', async (_label, onGet, statusCode) => {
        const { result } = commitWith(() => status(412), onGet);
        await expect(result).rejects.toMatchObject({ statusCode });
    });
});

describe('concurrent duplicate SHA-256 uploads', () => {
    const other = { 'or3-workspace': 'ws1', 'or3-hash': HASH, 'or3-intent': 'intent-other', 'or3-intent-expires': '1' };
    function duplicate(options: { marker?: () => unknown; head?: Record<string, unknown>; intents?: boolean; consume?: () => Promise<undefined> } = {}) {
        const consumeUploadIntent = vi.fn(options.consume ?? (async () => undefined));
        const send: Send = vi.fn(async (command: unknown) => {
            if (command instanceof HeadObjectCommand) return head({ Metadata: other, ...options.head });
            if (command instanceof GetObjectCommand) {
                const value = (options.marker ?? (() => ({ Body: Readable.from([markerBody()]) })))();
                if (value instanceof Error) throw value;
                return value;
            }
            return {};
        });
        const sync = options.intents === false ? undefined : { reserveUploadIntent: vi.fn(), consumeUploadIntent };
        return { send, consumeUploadIntent, result: adapter(send, { getSyncGateway: () => sync }).commit({} as H3Event, commitInput()) };
    }

    it('accepts identical bytes already committed by another intent and still consumes this intent', async () => {
        const { send, consumeUploadIntent, result } = duplicate();
        await expect(result).resolves.toBeUndefined();
        expect(consumeUploadIntent).toHaveBeenCalledWith(expect.anything(), {
            intentId: 'intent-1', workspaceId: 'ws1', hash: HASH, mimeType: 'image/png', sizeBytes: 3, storageId: KEY,
        });
        expect(send.mock.calls.some(([command]) => command instanceof PutObjectCommand)).toBe(false);
    });

    it('propagates a rejected reservation (expired or mismatched intent)', async () => {
        const { result } = duplicate({ consume: async () => { throw Object.assign(new Error('expired'), { statusCode: 409 }); } });
        await expect(result).rejects.toMatchObject({ statusCode: 409 });
    });

    it.each([
        ['no committed marker yet', { marker: () => notFound('NoSuchKey') }],
        ['marker for a different size', { marker: () => ({ Body: Readable.from([markerBody({ size_bytes: 4 })]) }) }],
        ['marker for a different MIME', { marker: () => ({ Body: Readable.from([markerBody({ mime_type: 'image/gif' })]) }) }],
        ['object-store checksum mismatch', { head: { ChecksumSHA256: 'wrong' } }],
        ['missing object-store checksum', { head: { ChecksumSHA256: undefined } }],
        ['no paired intent support', { intents: false }],
    ])('keeps rejecting with %s', async (_label, options) => {
        const { consumeUploadIntent, result } = duplicate(options);
        await expect(result).rejects.toMatchObject({ statusCode: 400, statusMessage: 'Uploaded object does not match upload intent' });
        expect(consumeUploadIntent).not.toHaveBeenCalled();
    });

    it('treats an unreadable marker as retryable', async () => {
        const { consumeUploadIntent, result } = duplicate({ marker: () => ({ Body: stalled('{') }) });
        await expect(result).rejects.toMatchObject({ statusCode: 502 });
        expect(consumeUploadIntent).not.toHaveBeenCalled();
    });

    it('never adopts a legacy MD5 object from another intent', async () => {
        const md5 = `md5:${'b'.repeat(32)}`;
        const consumeUploadIntent = vi.fn();
        const send: Send = vi.fn(async () => head({ Metadata: { ...other, 'or3-hash': md5 } }));
        await expect(adapter(send, { getSyncGateway: () => ({ reserveUploadIntent: vi.fn(), consumeUploadIntent }) })
            .commit({} as H3Event, commitInput({ hash: md5, storage_id: `ws1/${md5}` })))
            .rejects.toMatchObject({ statusCode: 400 });
        expect(consumeUploadIntent).not.toHaveBeenCalled();
    });
});

describe('chat attachment and template media transport bounds', () => {
    it('gives a chat attachment GET a body-sized header timeout inside its overall deadline', async () => {
        const send: Send = vi.fn()
            .mockResolvedValueOnce({}).mockResolvedValueOnce({ ETag: '"e"', VersionId: 'v1' })
            .mockResolvedValueOnce({ Body: { transformToWebStream: () => new Response('abc').body } });
        const response = await adapter(send).readChatAttachment({} as H3Event, { workspaceId: 'ws1', hash: HASH, storageId: KEY });
        expect(await response.text()).toBe('abc');
        const options = send.mock.calls[2]![1] as { requestTimeout: number; abortSignal: AbortSignal };
        expect(options.requestTimeout).toBe(15_000);
        expect(options.abortSignal).toBeInstanceOf(AbortSignal);
    });

    it('logs and maps a chat attachment transport failure', async () => {
        const send: Send = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(status(503, 'SlowDown'));
        await expect(adapter(send).readChatAttachment({} as H3Event, { workspaceId: 'ws1', hash: HASH, storageId: KEY }))
            .rejects.toMatchObject({ statusCode: 502 });
        expect(logged()).toContain('chat_attachment_read_failed');
    });

    it('cancels an unread SDK stream when template headers exceed the size limit', async () => {
        const cancel = vi.fn();
        const stream = new ReadableStream<Uint8Array>({ cancel });
        const send: Send = vi.fn(async () => ({
            Body: { transformToWebStream: () => stream }, ContentLength: 25 * 1024 * 1024 + 1,
        }));
        await expect(adapter(send).templateMedia.read('00000000-0000-4000-8000-000000000000'))
            .rejects.toThrow('Template image exceeds size limit');
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('binds template uploads to length and SHA-256 with a size-scaled timeout', async () => {
        const send: Send = vi.fn(async () => ({}));
        const bytes = new Uint8Array(3 * 1024 * 1024).fill(7);
        await adapter(send).templateMedia.put(bytes, 'image/webp');
        const [command, options] = send.mock.calls[0]! as [PutObjectCommand, { requestTimeout: number }];
        expect(command.input.ContentLength).toBe(bytes.byteLength);
        expect(command.input.ChecksumSHA256).toBe(createHash('sha256').update(bytes).digest('base64'));
        expect(options.requestTimeout).toBe(21_000);
        await adapter(send).templateMedia.put(new Uint8Array(0), 'image/webp');
        expect((send.mock.calls[1]![1] as { requestTimeout: number }).requestTimeout).toBe(15_000);
        const oversized = new Uint8Array(25 * 1024 * 1024 + 1);
        await adapter(send).templateMedia.put(oversized.subarray(1), 'image/webp');
        expect((send.mock.calls[2]![1] as { requestTimeout: number }).requestTimeout).toBe(60_000);
        await expect(adapter(send).templateMedia.put(oversized, 'image/webp')).rejects.toThrow('Template image exceeds size limit');
        expect(send).toHaveBeenCalledTimes(3);
    });

    it.each([
        ['complete', () => ({ Body: Readable.from([Buffer.from('img')]), ContentLength: 3 }), 'img'],
        ['unknown length', () => ({ Body: new Response('img').body }), 'img'],
        ['truncated body', () => ({ Body: new Response('im').body, ContentLength: 3 }), 'Template image length mismatch'],
        ['oversized header', () => ({ Body: stalled(), ContentLength: 25 * 1024 * 1024 + 1 }), 'Template image exceeds size limit'],
        ['stalled body', () => ({ Body: stalled() }), 'S3 response body stalled'],
    ])('reads template media with bounds (%s)', async (_label, get, expected) => {
        const send: Send = vi.fn(async () => get());
        const id = '00000000-0000-4000-8000-000000000000';
        const result = adapter(send).templateMedia.read(id);
        if (expected === 'img') expect(Buffer.from(await result).toString()).toBe('img');
        else await expect(result).rejects.toThrow(expected);
        expect(send.mock.calls[0]![1]).toEqual({ requestTimeout: 15_000 });
    });
});

describe('client ownership', () => {
    it('destroys only a client the adapter created', () => {
        const injected = { send: vi.fn(), destroy: vi.fn() };
        new S3StorageGatewayAdapter(config, { client: injected as unknown as Pick<S3Client, 'send'> }).destroy();
        expect(injected.destroy).not.toHaveBeenCalled();
        expect(() => new S3StorageGatewayAdapter(config).destroy()).not.toThrow();
    });

    it('shares one pooled client across factory-created adapters', async () => {
        Object.assign(process.env, {
            OR3_STORAGE_S3_REGION: 'us-east-1', OR3_STORAGE_S3_BUCKET: 'bucket',
            OR3_STORAGE_S3_ACCESS_KEY_ID: 'ak', OR3_STORAGE_S3_SECRET_ACCESS_KEY: SECRET,
        });
        (globalThis as typeof globalThis & { useRuntimeConfig?: unknown }).useRuntimeConfig = () => ({
            auth: { enabled: true }, storage: { enabled: true, provider: 's3' }, public: { storage: {} },
        });
        const first = createS3StorageGatewayAdapter() as unknown as { clientInstance: unknown; ownedClient?: unknown };
        const second = createS3StorageGatewayAdapter() as unknown as { clientInstance: unknown; ownedClient?: unknown };
        expect(first.clientInstance).toBe(second.clientInstance);
        expect(first.ownedClient).toBeUndefined();
    });
});
