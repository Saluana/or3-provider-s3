import { describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { H3Event } from 'h3';
import {
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
    S3Client,
} from '@aws-sdk/client-s3';
import { S3StorageGatewayAdapter } from '../s3-storage-gateway-adapter';
import { isS3NotFoundError } from '../s3-keys';
import type { UploadIntentReservationRequest } from '~~/server/sync/gateway/types';

/**
 * Optional compatibility test suite.
 *
 * This is intentionally skipped by default.
 * Enable by setting OR3_S3_INTEGRATION_TESTS=true and configuring:
 * - OR3_STORAGE_S3_ENDPOINT
 * - OR3_STORAGE_S3_REGION
 * - OR3_STORAGE_S3_BUCKET
 * - OR3_STORAGE_S3_ACCESS_KEY_ID
 * - OR3_STORAGE_S3_SECRET_ACCESS_KEY
 *
 * Then run: bunx vitest run src/runtime/server/storage/__tests__/minio.integration.test.ts
 */

function envOrThrow(key: string): string {
    const value = (process.env[key] ?? '').trim();
    if (!value) throw new Error(`Missing ${key}`);
    return value;
}

function maybeEnv(key: string): string | undefined {
    const value = (process.env[key] ?? '').trim();
    return value || undefined;
}

function sha256HashOf(bytes: Uint8Array): string {
    const hex = createHash('sha256').update(bytes).digest('hex');
    return `sha256:${hex}`;
}

const describeMinioIntegration = process.env.OR3_S3_INTEGRATION_TESTS === 'true'
    ? describe
    : describe.skip;

describeMinioIntegration('minio integration (opt-in)', () => {
    it.each([
        { mimeType: 'image/png', kind: 'image' as const, content: 'or3-s3-image', disposition: 'inline', hashForm: 'uppercase' },
        { mimeType: 'application/pdf', kind: 'pdf' as const, content: 'or3-s3-pdf', disposition: 'inline', hashForm: 'bare' },
        { mimeType: 'text/plain', kind: 'file' as const, content: '', disposition: 'attachment', hashForm: 'canonical' },
        { mimeType: 'text/plain', kind: 'file' as const, content: 'legacy backup original', disposition: 'attachment', hashForm: 'md5' },
        { mimeType: 'text/plain', kind: 'file' as const, content: '', disposition: 'attachment', hashForm: 'md5' },
        { mimeType: 'application/octet-stream', kind: 'file' as const, content: '', disposition: 'attachment', hashForm: 'large' },
    ])('presign → PUT → commit → canonical GET for $mimeType ($hashForm hash)', async ({ mimeType, kind, content, disposition, hashForm }) => {
        const endpoint = maybeEnv('OR3_STORAGE_S3_ENDPOINT');
        const region = envOrThrow('OR3_STORAGE_S3_REGION');
        const bucket = envOrThrow('OR3_STORAGE_S3_BUCKET');
        const accessKeyId = envOrThrow('OR3_STORAGE_S3_ACCESS_KEY_ID');
        const secretAccessKey = envOrThrow('OR3_STORAGE_S3_SECRET_ACCESS_KEY');
        const sessionToken = maybeEnv('OR3_STORAGE_S3_SESSION_TOKEN');

        const client = new S3Client({
            requestChecksumCalculation: 'WHEN_REQUIRED',
            region,
            endpoint,
            forcePathStyle: process.env.OR3_STORAGE_S3_FORCE_PATH_STYLE === 'true',
            credentials: {
                accessKeyId,
                secretAccessKey,
                sessionToken,
            },
        });
        let failMarkerWrite = false;
        client.middlewareStack.add((next, context) => async (args) => {
            if (failMarkerWrite && context.commandName === 'PutObjectCommand' &&
                (args.input as { Key?: string }).Key?.endsWith('.meta.json')) {
                failMarkerWrite = false;
                throw new Error('Simulated transient marker write failure');
            }
            return next(args);
        }, { step: 'initialize' });
        let failConsumption = kind === 'image';
        let now = Date.now();
        const reservations = new Map<string, UploadIntentReservationRequest & { storageId?: string }>();

        const adapter = new S3StorageGatewayAdapter(
            {
                endpoint,
                region,
                bucket,
                accessKeyId,
                secretAccessKey,
                sessionToken,
                forcePathStyle: process.env.OR3_STORAGE_S3_FORCE_PATH_STYLE === 'true',
                keyPrefix: (maybeEnv('OR3_STORAGE_S3_KEY_PREFIX') ?? '').replace(/\/?$/, '/').replace(/^\/$/, ''),
                urlTtlSeconds: 60,
                requireChecksum: true,
            },
            {
                client,
                now: () => now,
                getSyncGateway: () => ({
                    async reserveUploadIntent(_event, input) {
                        reservations.set(input.intentId, { ...input });
                    },
                    async consumeUploadIntent(_event, input) {
                        const reservation = reservations.get(input.intentId);
                        if (!reservation || reservation.workspaceId !== input.workspaceId ||
                            reservation.hash !== input.hash || reservation.mimeType !== input.mimeType ||
                            reservation.sizeBytes !== input.sizeBytes ||
                            (reservation.storageId !== undefined && reservation.storageId !== input.storageId)) {
                            throw Object.assign(new Error('Upload intent mismatched'), { statusCode: 409 });
                        }
                        if (reservation.expiresAt <= Math.floor(now / 1000)) {
                            throw Object.assign(new Error('Upload intent expired'), { statusCode: 409 });
                        }
                        if (failConsumption) {
                            failConsumption = false;
                            throw Object.assign(new Error('Temporary sync failure'), { statusCode: 503 });
                        }
                        reservation.storageId = input.storageId;
                    },
                }),
            }
        );

        // The provider validates the hash, size and MIME, not the file format.
        const bytes = hashForm === 'large' ? new Uint8Array(128 * 1024 * 1024).fill(17) : new TextEncoder().encode(content);
        if (kind === 'image') {
            const id = await adapter.templateMedia.put(bytes, mimeType);
            try { expect(await adapter.templateMedia.read(id)).toEqual(bytes); }
            finally { await adapter.templateMedia.remove(id); }
            await expect(adapter.templateMedia.read(id)).rejects.toThrow();
        }
        const canonicalHash = hashForm === 'md5'
            ? `md5:${createHash('md5').update(bytes).digest('hex')}` : sha256HashOf(bytes);
        const hash = hashForm === 'uppercase' ? canonicalHash.toUpperCase()
            : hashForm === 'bare' ? canonicalHash.slice('sha256:'.length) : canonicalHash;
        const workspaceId = `ws_s3_test_${crypto.randomUUID().replaceAll('-', '')}`;

        let presignUp = await adapter.presignUpload({} as unknown as H3Event, {
            workspaceId,
            hash,
            mimeType,
            sizeBytes: bytes.byteLength,
        });

        try {
            if (bytes.byteLength > 0 && hashForm !== 'large') {
                const mutated = bytes.slice();
                mutated[0] = mutated[0]! ^ 1;
                const rejected = await fetch(presignUp.url, {
                    method: 'PUT', headers: presignUp.headers, body: mutated,
                });
                expect(rejected.status).toBe(400);
            }
            const putRes = await fetch(presignUp.url, {
                method: presignUp.method ?? 'PUT',
                headers: presignUp.headers,
                body: bytes,
            });
            expect(putRes.ok).toBe(true);

            await expect(adapter.presignDownload({} as H3Event, { workspaceId, hash }))
                .rejects.toMatchObject({ statusCode: 404 });
            const commitInput = {
                workspace_id: workspaceId,
                intent_id: presignUp.intentId,
                hash,
                storage_id: presignUp.storageId,
                storage_provider_id: 's3',
                mime_type: mimeType,
                size_bytes: bytes.byteLength,
                name: 'integration',
                kind,
            };
            if (hashForm === 'md5' && bytes.byteLength) {
                // Legacy verification must hash bytes, not trust ETag or mutable metadata.
                const write = (Body: Uint8Array) => client.send(new PutObjectCommand({
                    Bucket: bucket, Key: presignUp.storageId, Body, ContentType: mimeType,
                    Metadata: { 'or3-hash': canonicalHash, 'or3-workspace': workspaceId,
                        'or3-intent': presignUp.intentId!, 'or3-intent-expires': String(presignUp.expiresAt) },
                }));
                await write(new Uint8Array(bytes.byteLength));
                await expect(adapter.commit({} as H3Event, commitInput)).rejects.toMatchObject({ statusCode: 400 });
                await write(bytes);
            }
            if (kind === 'image') {
                // An expired active reservation cannot publish a marker.
                now = presignUp.expiresAt! + 1;
                await expect(adapter.commit({} as H3Event, commitInput))
                    .rejects.toMatchObject({ statusCode: 409 });
                await expect(adapter.presignDownload({} as H3Event, { workspaceId, hash: canonicalHash }))
                    .rejects.toMatchObject({ statusCode: 404 });
                now = Date.now();
                presignUp = await adapter.presignUpload({} as H3Event, {
                    workspaceId, hash, mimeType, sizeBytes: bytes.byteLength,
                });
                expect((await fetch(presignUp.url, {
                    method: 'PUT', headers: presignUp.headers, body: bytes,
                })).ok).toBe(true);
                commitInput.intent_id = presignUp.intentId;
                await expect(adapter.commit({} as H3Event, commitInput))
                    .rejects.toMatchObject({ statusCode: 503 });
                await expect(adapter.presignDownload({} as H3Event, { workspaceId, hash: canonicalHash }))
                    .rejects.toMatchObject({ statusCode: 404 });
                failMarkerWrite = true;
                await expect(adapter.commit({} as H3Event, commitInput))
                    .rejects.toMatchObject({ statusCode: 502 });
                await expect(adapter.presignDownload({} as H3Event, { workspaceId, hash: canonicalHash }))
                    .rejects.toMatchObject({ statusCode: 404 });
                // An expired consumed receipt cannot create an uncharged commit.
                now = presignUp.expiresAt! + 1;
                await expect(adapter.commit({} as H3Event, commitInput))
                    .rejects.toMatchObject({ statusCode: 409 });
                await expect(adapter.presignDownload({} as H3Event, { workspaceId, hash: canonicalHash }))
                    .rejects.toMatchObject({ statusCode: 404 });
                presignUp = await adapter.presignUpload({} as H3Event, {
                    workspaceId, hash, mimeType, sizeBytes: bytes.byteLength,
                });
                expect((await fetch(presignUp.url, {
                    method: 'PUT', headers: presignUp.headers, body: bytes,
                })).ok).toBe(true);
                commitInput.intent_id = presignUp.intentId;
            }
            if (kind === 'pdf') {
                failMarkerWrite = true;
                await expect(adapter.commit({} as H3Event, commitInput))
                    .rejects.toMatchObject({ statusCode: 502 });
                await expect(adapter.presignDownload({} as H3Event, { workspaceId, hash: canonicalHash }))
                    .rejects.toMatchObject({ statusCode: 404 });
            }
            await Promise.all([
                adapter.commit({} as H3Event, commitInput),
                adapter.commit({} as H3Event, commitInput),
            ]);
            now = Date.now();
            if (hashForm === 'md5') {
                // Neither a replayed nor a fresh URL may replace committed MD5 bytes.
                const fresh = await adapter.presignUpload({} as H3Event, {
                    workspaceId, hash, mimeType, sizeBytes: bytes.byteLength,
                });
                for (const grant of [presignUp, fresh]) {
                    expect((await fetch(grant.url, { method: 'PUT', headers: grant.headers, body: bytes })).status).toBe(412);
                }
                // Dropping the condition breaks the signature instead of bypassing it.
                const { 'If-None-Match': _condition, ...unconditional } = fresh.headers!;
                expect((await fetch(fresh.url, { method: 'PUT', headers: unconditional, body: bytes })).ok).toBe(false);
            }
            // A bad commit payload must never erase an existing committed object.
            await expect(adapter.commit({} as H3Event, { ...commitInput, size_bytes: bytes.byteLength + 1 }))
                .rejects.toMatchObject({ statusCode: 400 });
            await expect(adapter.deleteObject({} as H3Event, { workspaceId, hash }))
                .rejects.toMatchObject({ statusCode: 503 });
            expect(await adapter.gc({} as H3Event, { workspace_id: workspaceId, retention_seconds: 0 }))
                .toMatchObject({ status: 'disabled', reason: 'deletion_coordination_required' });

            const presignDown = await adapter.presignDownload({} as unknown as H3Event, {
                workspaceId,
                hash: canonicalHash,
                mimeType,
                disposition,
                filename: 'integration',
                verifyContent: true,
            });
            expect(presignDown.verifiedContent).toEqual(hashForm === 'md5'
                ? undefined : { hash: canonicalHash, sizeBytes: bytes.byteLength });

            const getRes = await fetch(presignDown.url, {
                method: presignDown.method ?? 'GET',
                headers: presignDown.headers,
            });
            expect(getRes.ok).toBe(true);
            expect(getRes.headers.get('content-type')).toBe(kind === 'file' ? 'application/octet-stream' : mimeType);
            expect(getRes.headers.get('content-disposition')).toContain(disposition);
            const downloaded = new Uint8Array(await getRes.arrayBuffer());
            expect(sha256HashOf(downloaded)).toBe(sha256HashOf(bytes));

            if (kind === 'image') {
                const repeatedUpload = await adapter.presignUpload({} as H3Event, {
                    workspaceId, hash: canonicalHash, mimeType, sizeBytes: bytes.byteLength,
                });
                const repeatedPut = await fetch(repeatedUpload.url, {
                    method: 'PUT', headers: repeatedUpload.headers, body: bytes,
                });
                expect(repeatedPut.ok).toBe(true);
                const repeatedCommit = { ...commitInput, hash: canonicalHash, intent_id: repeatedUpload.intentId };
                await adapter.commit({} as H3Event, repeatedCommit);

                // A conflicting marker must not authorize a different object scope.
                await client.send(new PutObjectCommand({
                    Bucket: bucket, Key: `${presignUp.storageId}.meta.json`,
                    Body: JSON.stringify({ workspace_id: 'other-workspace' }),
                    ContentType: 'application/json',
                }));
                await expect(adapter.commit({} as H3Event, repeatedCommit))
                    .rejects.toMatchObject({ statusCode: 409 });
            }

        } finally {
            // Only the isolated test fixture is removed, including on failure.
            const objectKey = presignUp.storageId!;
            await client
                .send(
                    new DeleteObjectsCommand({
                        Bucket: bucket,
                        Delete: {
                            Objects: [
                                { Key: objectKey },
                                { Key: `${objectKey}.meta.json` },
                            ],
                            Quiet: true,
                        },
                    })
                );
            client.destroy();
        }
    // Includes a real 128 MiB transfer above the old provider-only ceiling.
    }, 60_000);
});

/** Host qualification: object-store guarantees the adapter's commit model relies
 * on. A host that fails these must not be used, whatever its compatibility label. */
describeMinioIntegration('S3 host qualification (opt-in)', () => {
    function environment() {
        const config = {
            endpoint: maybeEnv('OR3_STORAGE_S3_ENDPOINT'),
            region: envOrThrow('OR3_STORAGE_S3_REGION'),
            bucket: envOrThrow('OR3_STORAGE_S3_BUCKET'),
            accessKeyId: envOrThrow('OR3_STORAGE_S3_ACCESS_KEY_ID'),
            secretAccessKey: envOrThrow('OR3_STORAGE_S3_SECRET_ACCESS_KEY'),
            sessionToken: maybeEnv('OR3_STORAGE_S3_SESSION_TOKEN'),
            forcePathStyle: process.env.OR3_STORAGE_S3_FORCE_PATH_STYLE === 'true',
            keyPrefix: (maybeEnv('OR3_STORAGE_S3_KEY_PREFIX') ?? '').replace(/\/?$/, '/').replace(/^\/$/, ''),
            urlTtlSeconds: 60,
            requireChecksum: true,
        };
        const client = new S3Client({
            requestChecksumCalculation: 'WHEN_REQUIRED', region: config.region, endpoint: config.endpoint,
            forcePathStyle: config.forcePathStyle,
            credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, sessionToken: config.sessionToken },
        });
        const reservations = new Map<string, UploadIntentReservationRequest>();
        // No injected client: these cases exercise the hardened, pooled-style transport.
        const adapter = new S3StorageGatewayAdapter(config, {
            getSyncGateway: () => ({
                async reserveUploadIntent(_event, input) { reservations.set(input.intentId, { ...input }); },
                async consumeUploadIntent(_event, input) {
                    const reservation = reservations.get(input.intentId);
                    if (!reservation || reservation.workspaceId !== input.workspaceId || reservation.hash !== input.hash ||
                        reservation.sizeBytes !== input.sizeBytes || reservation.mimeType !== input.mimeType) {
                        throw Object.assign(new Error('Upload intent mismatched'), { statusCode: 409 });
                    }
                },
            }),
        });
        const workspaceId = `ws_s3_qual_${crypto.randomUUID().replaceAll('-', '')}`;
        const keys = new Set<string>();
        async function cleanup() {
            try {
                if (keys.size) {
                    await client.send(new DeleteObjectsCommand({ Bucket: config.bucket, Delete: {
                        Objects: [...keys].flatMap(key => [{ Key: key }, { Key: `${key}.meta.json` }]), Quiet: true,
                    } }));
                }
            } finally {
                adapter.destroy();
                client.destroy();
            }
        }
        return { config, client, adapter, workspaceId, keys, cleanup };
    }

    async function presign(env: ReturnType<typeof environment>, bytes: Uint8Array) {
        const upload = await env.adapter.presignUpload({} as H3Event, {
            workspaceId: env.workspaceId, hash: sha256HashOf(bytes), mimeType: 'application/octet-stream', sizeBytes: bytes.byteLength,
        });
        env.keys.add(upload.storageId!);
        return upload;
    }

    function commitInput(env: ReturnType<typeof environment>, bytes: Uint8Array, intentId: string, storageId: string) {
        return {
            workspace_id: env.workspaceId, intent_id: intentId, hash: sha256HashOf(bytes), storage_id: storageId,
            storage_provider_id: 's3', mime_type: 'application/octet-stream', size_bytes: bytes.byteLength, name: 'q', kind: 'file',
        };
    }

    async function downloadHash(env: ReturnType<typeof environment>, bytes: Uint8Array) {
        const download = await env.adapter.presignDownload({} as H3Event, {
            workspaceId: env.workspaceId, hash: sha256HashOf(bytes), verifyContent: true,
        });
        const response = await fetch(download.url);
        expect(response.ok).toBe(true);
        return { download, hash: sha256HashOf(new Uint8Array(await response.arrayBuffer())) };
    }

    it('P0-Q1: rejects a corrupted body and never creates the object', async () => {
        const env = environment();
        try {
            const bytes = randomBytes(64 * 1024);
            const upload = await presign(env, bytes);
            const corrupted = Buffer.from(bytes);
            corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 0xff;
            const rejected = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: corrupted });
            expect(rejected.status).toBe(400);
            const missing = await env.client.send(new HeadObjectCommand({ Bucket: env.config.bucket, Key: upload.storageId! }))
                .then(() => undefined, (error: unknown) => error);
            expect(isS3NotFoundError(missing)).toBe(true);
            await expect(env.adapter.commit({} as H3Event, commitInput(env, bytes, upload.intentId!, upload.storageId!)))
                .rejects.toMatchObject({ statusCode: 404 });
        } finally { await env.cleanup(); }
    }, 60_000);

    it('P0-Q2: an interrupted overwrite PUT leaves committed bytes intact', async () => {
        const env = environment();
        try {
            const bytes = randomBytes(2 * 1024 * 1024);
            const first = await presign(env, bytes);
            expect((await fetch(first.url, { method: 'PUT', headers: first.headers, body: bytes })).ok).toBe(true);
            await env.adapter.commit({} as H3Event, commitInput(env, bytes, first.intentId!, first.storageId!));
            const before = await env.client.send(new HeadObjectCommand({ Bucket: env.config.bucket, Key: first.storageId! }));

            // A second signed upload of the same key is cut off half-way.
            const second = await presign(env, bytes);
            await new Promise<void>((resolve) => {
                const url = new URL(second.url);
                const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: 'PUT', headers: second.headers });
                req.on('error', () => resolve());
                req.on('response', (response) => { response.resume(); resolve(); });
                req.write(bytes.subarray(0, bytes.length / 2), () => {
                    setTimeout(() => { req.destroy(); resolve(); }, 100);
                });
            });
            await new Promise((resolve) => setTimeout(resolve, 1_000));

            const after = await env.client.send(new HeadObjectCommand({ Bucket: env.config.bucket, Key: first.storageId! }));
            expect(after.ETag).toBe(before.ETag);
            expect(after.ContentLength).toBe(bytes.byteLength);
            expect(after.Metadata?.['or3-intent']).toBe(first.intentId);
            const { download, hash } = await downloadHash(env, bytes);
            expect(download.verifiedContent).toEqual({ hash: sha256HashOf(bytes), sizeBytes: bytes.byteLength });
            expect(hash).toBe(sha256HashOf(bytes));
            // The committed original's intent replays; the interrupted intent converges
            // on the identical committed bytes only through its own reservation.
            await env.adapter.commit({} as H3Event, commitInput(env, bytes, first.intentId!, first.storageId!));
            await env.adapter.commit({} as H3Event, commitInput(env, bytes, second.intentId!, second.storageId!));
        } finally { await env.cleanup(); }
    }, 60_000);

    it('converges concurrent uploads of identical bytes under separate intents', async () => {
        const env = environment();
        try {
            const bytes = randomBytes(32 * 1024);
            const a = await presign(env, bytes);
            const b = await presign(env, bytes);
            expect((await fetch(a.url, { method: 'PUT', headers: a.headers, body: bytes })).ok).toBe(true);
            expect((await fetch(b.url, { method: 'PUT', headers: b.headers, body: bytes })).ok).toBe(true);
            // B's PUT replaced A's metadata. Without a committed marker A must still fail.
            await expect(env.adapter.commit({} as H3Event, commitInput(env, bytes, a.intentId!, a.storageId!)))
                .rejects.toMatchObject({ statusCode: 400 });
            await env.adapter.commit({} as H3Event, commitInput(env, bytes, b.intentId!, b.storageId!));
            await env.adapter.commit({} as H3Event, commitInput(env, bytes, a.intentId!, a.storageId!));
            expect((await downloadHash(env, bytes)).hash).toBe(sha256HashOf(bytes));
        } finally { await env.cleanup(); }
    }, 60_000);

    it('reports missing keys as 404 on HEAD, GET and the adapter boundary', async () => {
        const env = environment();
        try {
            const bytes = randomBytes(16);
            const key = `${env.config.keyPrefix}${env.workspaceId}/${sha256HashOf(bytes)}`;
            for (const command of [
                new HeadObjectCommand({ Bucket: env.config.bucket, Key: key }),
                new GetObjectCommand({ Bucket: env.config.bucket, Key: key }),
            ]) {
                const error = await env.client.send(command as HeadObjectCommand).then(() => undefined, (e: unknown) => e);
                expect(isS3NotFoundError(error)).toBe(true);
            }
            await expect(env.adapter.presignDownload({} as H3Event, { workspaceId: env.workspaceId, hash: sha256HashOf(bytes) }))
                .rejects.toMatchObject({ statusCode: 404 });
            await expect(env.adapter.commit({} as H3Event, commitInput(env, bytes, 'missing-intent', key)))
                .rejects.toMatchObject({ statusCode: 404 });
        } finally { await env.cleanup(); }
    }, 60_000);
});
