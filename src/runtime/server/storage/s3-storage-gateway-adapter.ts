import type { H3Event } from 'h3';
import { createError } from 'h3';
import {
    S3Client,
    PutObjectCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    type HeadObjectCommandOutput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { useRuntimeConfig } from '#imports';
import type {
    StorageGatewayAdapter,
    PresignUploadRequest,
    PresignUploadResponse,
    PresignDownloadRequest,
    PresignDownloadResponse,
    DeleteObjectRequest,
} from '~~/server/storage/gateway/types';
import type { SyncGatewayAdapter } from '~~/server/sync/gateway/types';
import { getActiveSyncGatewayAdapter } from '~~/server/sync/gateway/registry';
import {
    assertValidWorkspaceId,
    buildS3MarkerKey,
    buildS3ObjectKey,
    requireS3Hash,
    hashToBase64Checksum,
    isS3NotFoundError,
    encodeDownloadFilename,
} from './s3-keys';
import { validateS3StorageConfig } from './s3-config';
import { createHash, randomUUID } from 'node:crypto';
import { observeS3StorageUsage } from './s3-storage-usage';
import { createHardenedS3Client, getPooledS3Client, hashPrefix, logS3Diagnostic, S3_BODY_REQUEST_TIMEOUT_MS } from './s3-client';
import { consumeBoundedStream, discardBody, readBoundedBytes, S3StreamLimitError } from './s3-stream';

type CommitInput = {
    workspace_id: string;
    intent_id: string;
    hash: string;
    storage_id: string;
    storage_provider_id: string;
    mime_type: string;
    size_bytes: number;
    name: string;
    kind: 'image' | 'pdf' | 'file';
    width?: number;
    height?: number;
    page_count?: number;
};

type GcInput = {
    workspace_id: string;
    retention_seconds: number;
    limit?: number;
};

type IntentSyncGateway = Pick<
    SyncGatewayAdapter,
    'capabilities' | 'queryCanonicalStorage' | 'reserveUploadIntent' | 'consumeUploadIntent' | 'cancelUploadIntent'
>;

function assertObject(value: unknown, message: string): Record<string, unknown> {
    if (!value || typeof value !== 'object') {
        throw createError({ statusCode: 400, statusMessage: message });
    }
    return value as Record<string, unknown>;
}

function assertString(value: unknown, message: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw createError({ statusCode: 400, statusMessage: message });
    }
    return value;
}

function assertInt(value: unknown, message: string, opts?: { min?: number; optional?: boolean }): number | undefined {
    if (value === undefined) {
        if (opts?.optional) return undefined;
        throw createError({ statusCode: 400, statusMessage: message });
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
        throw createError({ statusCode: 400, statusMessage: message });
    }
    if (opts?.min !== undefined && value < opts.min) {
        throw createError({ statusCode: 400, statusMessage: message });
    }
    return value;
}

function parseCommitInput(input: unknown): CommitInput {
    const obj = assertObject(input, 'Invalid commit payload');
    const kind = assertString(obj.kind, 'Invalid kind');
    if (kind !== 'image' && kind !== 'pdf' && kind !== 'file') {
        throw createError({ statusCode: 400, statusMessage: 'Invalid kind' });
    }

    return {
        workspace_id: assertString(obj.workspace_id, 'Invalid workspace_id'),
        intent_id: assertString(obj.intent_id, 'Invalid intent_id'),
        hash: requireS3Hash(assertString(obj.hash, 'Invalid hash')),
        storage_id: assertString(obj.storage_id, 'Invalid storage_id'),
        storage_provider_id: assertString(obj.storage_provider_id, 'Invalid storage_provider_id'),
        mime_type: assertUploadMimeType(obj.mime_type),
        size_bytes: assertInt(obj.size_bytes, 'Invalid size_bytes', { min: 0 }) as number,
        name: assertString(obj.name, 'Invalid name'),
        kind,
        width: assertInt(obj.width, 'Invalid width', { min: 1, optional: true }),
        height: assertInt(obj.height, 'Invalid height', { min: 1, optional: true }),
        page_count: assertInt(obj.page_count, 'Invalid page_count', { min: 1, optional: true }),
    };
}

function parseGcInput(input: unknown): GcInput {
    const obj = assertObject(input, 'Invalid gc payload');
    const workspaceId = assertString(obj.workspace_id, 'Invalid workspace_id');
    assertValidWorkspaceId(workspaceId);
    return {
        workspace_id: workspaceId,
        retention_seconds: assertInt(obj.retention_seconds, 'Invalid retention_seconds', { min: 0 }) as number,
        limit: assertInt(obj.limit, 'Invalid limit', { min: 1, optional: true }),
    };
}

function clampTtlSeconds(ttlSeconds: number): number {
    const MAX = 60 * 60;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return 900;
    return Math.min(Math.floor(ttlSeconds), MAX);
}

function expiresInMsToSeconds(expiresInMs: number | undefined, fallbackSeconds: number): number {
    if (!expiresInMs || !Number.isFinite(expiresInMs) || expiresInMs <= 0) {
        return clampTtlSeconds(fallbackSeconds);
    }
    return clampTtlSeconds(Math.ceil(expiresInMs / 1000));
}

function normalizeMime(value: string): string {
    return value.split(';', 1)[0]?.trim().toLowerCase() || value.trim().toLowerCase();
}

const MAX_MIME_TYPE_LENGTH = 255;

/** A signed Content-Type must be a single printable ASCII header value. */
function assertUploadMimeType(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_MIME_TYPE_LENGTH ||
        /[^ -~]/.test(value)) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid mime_type' });
    }
    return value;
}

const SAFE_INLINE_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'application/pdf',
]);

function resolveDownloadHeaders(input: PresignDownloadRequest): {
    mimeType: string;
    disposition: 'inline' | 'attachment';
    encodedFilename: string;
} {
    const requestedMime = normalizeMime(input.mimeType ?? '');
    const safeInline = SAFE_INLINE_MIME_TYPES.has(requestedMime);
    const mimeType = safeInline ? requestedMime : 'application/octet-stream';
    const disposition = safeInline && input.disposition === 'inline'
        ? 'inline'
        : 'attachment';
    return { mimeType, disposition, encodedFilename: encodeDownloadFilename(input.filename) };
}

const MAX_UPLOAD_SIZE_BYTES = 1024 * 1024 * 1024;
/** Whole-operation bound (all SDK attempts, and the marker body read) for
 * marker writes and reads. The SDK parses their XML error bodies inside
 * `send()`, so this also covers an injected client without timeouts. A
 * hardened client's three 5-second attempts fit inside it. */
const MARKER_DEADLINE_MS = 20_000;
/** Longest gap between object-body chunks before the read is abandoned. */
const BODY_IDLE_TIMEOUT_MS = 15_000;
const MARKER_IDLE_TIMEOUT_MS = 5_000;
const MARKER_MAX_BYTES = 16 * 1024;
const CHAT_ATTACHMENT_DEADLINE_MS = 30_000;
const TEMPLATE_MEDIA_MAX_BYTES = 25 * 1024 * 1024;

/** Upload time is part of a PUT's time to response headers. Assume at least
 * 512 KiB/s, bounded to 15-60 seconds. */
function templatePutTimeoutMs(sizeBytes: number): number {
    return Math.min(60_000, S3_BODY_REQUEST_TIMEOUT_MS + Math.ceil(sizeBytes / (512 * 1024)) * 1_000);
}

function httpStatus(error: unknown): number | undefined {
    const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null | undefined)?.$metadata?.httpStatusCode;
    return typeof status === 'number' ? status : undefined;
}

function isPreconditionFailed(error: unknown): boolean {
    return httpStatus(error) === 412 || (error as { name?: unknown } | null | undefined)?.name === 'PreconditionFailed';
}

function markerMatchesCommit(marker: unknown, body: CommitInput, expectedMime: string): boolean {
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return false;
    const value = marker as Record<string, unknown>;
    return value.workspace_id === body.workspace_id &&
        value.hash === body.hash &&
        value.storage_id === body.storage_id &&
        value.size_bytes === body.size_bytes &&
        typeof value.mime_type === 'string' &&
        normalizeMime(value.mime_type) === expectedMime;
}

export interface S3AdapterConfig {
    endpoint?: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    forcePathStyle: boolean;
    keyPrefix: string;
    urlTtlSeconds: number;
    requireChecksum: boolean;
}

function templateMediaKey(prefix: string, id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid template media ID');
    return prefix + 'template-media/' + id;
}

export class S3StorageGatewayAdapter implements StorageGatewayAdapter {
    id = 's3';

    private readonly clientInstance: Pick<S3Client, 'send'>;
    /** Present only when this instance built its own client. Injected and
     * pooled clients are never destroyed here. */
    private readonly ownedClient?: S3Client;
    private readonly nowFn: () => number;
    private readonly getSyncGatewayFn: () => IntentSyncGateway | undefined;
    private readonly randomIdFn: () => string;
    private readonly streamIdleTimeoutMs?: number;

    constructor(
        private readonly cfg: S3AdapterConfig,
        deps?: {
            client?: Pick<S3Client, 'send'>;
            now?: () => number;
            getSyncGateway?: () => IntentSyncGateway | undefined;
            randomId?: () => string;
            /** Internal: overrides every body idle watchdog (tests). */
            streamIdleTimeoutMs?: number;
        }
    ) {
        if (deps?.client) {
            this.clientInstance = deps.client;
        } else {
            this.ownedClient = createHardenedS3Client(cfg);
            this.clientInstance = this.ownedClient;
        }
        this.nowFn = deps?.now ?? (() => Date.now());
        this.getSyncGatewayFn = deps?.getSyncGateway ?? (() => getActiveSyncGatewayAdapter() ?? undefined);
        this.randomIdFn = deps?.randomId ?? randomUUID;
        this.streamIdleTimeoutMs = deps?.streamIdleTimeoutMs;
    }

    /** Releases sockets of a client this adapter created. A no-op for an
     * injected or pooled client. */
    destroy(): void {
        this.ownedClient?.destroy();
    }

    readonly templateMedia = {
        put: async (bytes: Uint8Array, mimeType: string) => {
            if (bytes.byteLength > TEMPLATE_MEDIA_MAX_BYTES) throw new Error('Template image exceeds size limit');
            const id = randomUUID();
            await this.clientInstance.send(new PutObjectCommand({
                Bucket: this.cfg.bucket, Key: templateMediaKey(this.cfg.keyPrefix, id), Body: bytes, ContentType: mimeType,
                ContentLength: bytes.byteLength,
                ChecksumSHA256: createHash('sha256').update(bytes).digest('base64'),
            }), { requestTimeout: templatePutTimeoutMs(bytes.byteLength) });
            return id;
        },
        read: async (id: string) => {
            const object = await this.clientInstance.send(new GetObjectCommand({
                Bucket: this.cfg.bucket, Key: templateMediaKey(this.cfg.keyPrefix, id),
            }), { requestTimeout: S3_BODY_REQUEST_TIMEOUT_MS });
            if (!object.Body) throw new Error('Template image missing');
            // The template store always requests the complete object.
            if (object.$metadata?.httpStatusCode === 206) {
                discardBody(object.Body);
                throw new Error('Partial template image response');
            }
            if (typeof object.ContentLength === 'number' && object.ContentLength > TEMPLATE_MEDIA_MAX_BYTES) {
                discardBody(object.Body);
                throw new Error('Template image exceeds size limit');
            }
            let bytes: Buffer;
            try {
                bytes = await readBoundedBytes(object.Body, {
                    maxBytes: TEMPLATE_MEDIA_MAX_BYTES, idleTimeoutMs: this.idle(BODY_IDLE_TIMEOUT_MS),
                });
            } catch (error) {
                if (error instanceof S3StreamLimitError) throw new Error('Template image exceeds size limit');
                throw error;
            }
            if (object.ContentLength !== undefined && bytes.byteLength !== object.ContentLength) {
                throw new Error('Template image length mismatch');
            }
            return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        },
        remove: async (id: string) => {
            await this.clientInstance.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: templateMediaKey(this.cfg.keyPrefix, id) }));
        },
    };

    private idle(defaultMs: number): number {
        return this.streamIdleTimeoutMs ?? defaultMs;
    }

    private now(): number {
        return this.nowFn();
    }

    get atomicUploadQuota() {
        return this.getSyncGatewayFn()?.capabilities?.atomicUploadQuota;
    }

    async observeUsage(event: H3Event, workspaceId: string, payload?: Record<string, unknown>) {
        return observeS3StorageUsage(event, workspaceId, this.cfg, this.clientInstance, this.getSyncGatewayFn(), payload);
    }

    /** Legacy identities cannot be verified from ETag (multipart/encrypted
     * objects differ). Hash a bounded stream before consuming any reservation.
     * The read is pinned to the HEAD's ETag; S3 errors propagate to `commit`. */
    private async verifyLegacyObject(key: string, hash: string, size: number, etag: string): Promise<boolean> {
        if (!Number.isSafeInteger(size) || size < 0 || size > MAX_UPLOAD_SIZE_BYTES) return false;
        const object = await this.clientInstance.send(
            new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key, IfMatch: etag }),
            { requestTimeout: S3_BODY_REQUEST_TIMEOUT_MS },
        );
        if (!object.Body) return false;
        if (typeof object.ContentLength === 'number' && object.ContentLength !== size) {
            discardBody(object.Body);
            return false;
        }
        const digest = createHash('md5');
        let bytes: number;
        try {
            bytes = await consumeBoundedStream(object.Body, {
                maxBytes: size,
                idleTimeoutMs: this.idle(BODY_IDLE_TIMEOUT_MS),
                onChunk: (chunk) => { digest.update(chunk); },
            });
        } catch (error) {
            if (error instanceof S3StreamLimitError) return false;
            throw error;
        }
        return bytes === size && `md5:${digest.digest('hex')}` === hash;
    }

    /** Maps legacy verification failures to retryable, non-leaking HTTP errors. */
    private async verifyLegacyCommit(key: string, body: CommitInput, etag: string | undefined): Promise<boolean> {
        const context = { operation: 'commit', workspaceId: body.workspace_id, hash: hashPrefix(body.hash) };
        if (!etag) {
            // Never read unpinned bytes: the object could change mid-verification.
            logS3Diagnostic('warn', 'legacy_verification_missing_etag', context);
            throw createError({ statusCode: 502, statusMessage: 'S3 legacy verification failed' });
        }
        try {
            return await this.verifyLegacyObject(key, body.hash, body.size_bytes, etag);
        } catch (error) {
            if (isS3NotFoundError(error)) {
                throw createError({ statusCode: 404, statusMessage: 'Uploaded file not found' });
            }
            if (isPreconditionFailed(error)) {
                // Replaced between HEAD and GET. A replayed commit re-HEADs the
                // new object; the upload itself need not be repeated.
                throw createError({ statusCode: 503, statusMessage: 'Uploaded object changed during verification' });
            }
            logS3Diagnostic('warn', 'legacy_verification_failed', context, error);
            throw createError({ statusCode: 502, statusMessage: 'S3 legacy verification failed' });
        }
    }

    /** Reads a commit marker. `null` means absent; `{ value: undefined }` means
     * present but unusable (malformed or oversized). Transport errors throw. */
    private async readCommitMarker(markerKey: string): Promise<{ value: unknown } | null> {
        const signal = AbortSignal.timeout(MARKER_DEADLINE_MS);
        let object;
        try {
            object = await this.clientInstance.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: markerKey }),
                { abortSignal: signal });
        } catch (error) {
            if (isS3NotFoundError(error)) return null;
            throw error;
        }
        if (!object.Body) return { value: undefined };
        if (typeof object.ContentLength === 'number' && object.ContentLength > MARKER_MAX_BYTES) {
            discardBody(object.Body);
            return { value: undefined };
        }
        let bytes: Buffer;
        try {
            bytes = await readBoundedBytes(object.Body, {
                maxBytes: MARKER_MAX_BYTES, idleTimeoutMs: this.idle(MARKER_IDLE_TIMEOUT_MS), signal,
            });
        } catch (error) {
            if (error instanceof S3StreamLimitError) return { value: undefined };
            throw error;
        }
        try {
            return { value: JSON.parse(bytes.toString('utf8')) as unknown };
        } catch {
            // An invalid marker cannot prove a previous matching commit.
            return { value: undefined };
        }
    }

    async presignUpload(event: H3Event, input: PresignUploadRequest): Promise<PresignUploadResponse> {
        void event;
        if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0) {
            throw createError({ statusCode: 400, statusMessage: 'Upload size must be a nonnegative integer' });
        }
        if (input.sizeBytes > MAX_UPLOAD_SIZE_BYTES) {
            throw createError({ statusCode: 413, statusMessage: `Upload exceeds ${MAX_UPLOAD_SIZE_BYTES} byte limit` });
        }
        const mimeType = assertUploadMimeType(input.mimeType);
        const hash = requireS3Hash(input.hash);
        const legacy = hash.startsWith('md5:');
        const key = buildS3ObjectKey({
            keyPrefix: this.cfg.keyPrefix,
            workspaceId: input.workspaceId,
            hash,
        });

        const expiresIn = expiresInMsToSeconds(input.expiresInMs, this.cfg.urlTtlSeconds);
        const intentId = this.randomIdFn();
        const expiresAt = this.now() + expiresIn * 1000;
        const sync = this.getSyncGatewayFn();
        const supportsIntents = Boolean(sync?.reserveUploadIntent && sync.consumeUploadIntent);
        if (!supportsIntents && (input.workspaceQuotaBytes !== undefined ||
            sync?.reserveUploadIntent || sync?.consumeUploadIntent)) {
            throw createError({
                statusCode: 503,
                statusMessage: 'Atomic upload quota reservations require sync-provider support',
            });
        }
        if (sync?.reserveUploadIntent) {
            await sync.reserveUploadIntent(event, {
                intentId,
                workspaceId: input.workspaceId,
                hash,
                mimeType: normalizeMime(mimeType),
                sizeBytes: input.sizeBytes,
                expiresAt: Math.floor(expiresAt / 1000),
                workspaceQuotaBytes: input.workspaceQuotaBytes,
            });
        }

        const command = new PutObjectCommand({
            Bucket: this.cfg.bucket,
            Key: key,
            ContentType: mimeType,
            ContentLength: input.sizeBytes,
            // MD5 does not bind the bytes: a replayed or second URL could swap a
            // same-length collision under a committed marker. Backup restores
            // still need these identities, so their PUT may only create the key.
            ...(legacy ? { ContentMD5: hashToBase64Checksum(hash), IfNoneMatch: '*' }
                : { ChecksumSHA256: hashToBase64Checksum(hash) }),
            Metadata: {
                'or3-hash': hash,
                'or3-workspace': input.workspaceId,
                'or3-intent': intentId,
                'or3-intent-expires': String(expiresAt),
            },
        });

        let url: string;
        try {
            url = await getSignedUrl(this.clientInstance as S3Client, command, {
                expiresIn, unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
            });
        } catch (error) {
            if (sync?.cancelUploadIntent) {
                await sync.cancelUploadIntent(event, {
                    workspaceId: input.workspaceId,
                    intentId,
                }).catch(() => {});
            }
            throw error;
        }

        const headers: Record<string, string> = {
            'Content-Type': mimeType,
            'Content-Length': String(input.sizeBytes),
            ...(legacy ? { 'Content-MD5': hashToBase64Checksum(hash), 'If-None-Match': '*' }
                : { 'x-amz-checksum-sha256': hashToBase64Checksum(hash) }),
        };

        return {
            url,
            method: 'PUT',
            headers,
            expiresAt,
            storageId: key,
            intentId,
        };
    }

    /** The host checks membership, canonical metadata and the streamed digest. */
    async readChatAttachment(event: H3Event, input: { workspaceId: string; hash: string; storageId: string }): Promise<Response> {
        const { resolveSessionContext } = await import('~~/server/auth/session');
        const { requireCan } = await import('~~/server/auth/can');
        const session = await resolveSessionContext(event);
        if (!session.authenticated || !session.user?.id) throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
        requireCan(session, 'workspace.read', { kind: 'workspace', id: input.workspaceId });
        const hash = requireS3Hash(input.hash);
        const key = buildS3ObjectKey({ ...input, hash, keyPrefix: this.cfg.keyPrefix });
        if (!hash.startsWith('sha256:') || input.storageId !== key) {
            throw createError({ statusCode: 404, statusMessage: 'File not found' });
        }
        const Bucket = this.cfg.bucket;
        try {
            const abortSignal = AbortSignal.timeout(CHAT_ATTACHMENT_DEADLINE_MS);
            // Never read staging keys or objects without their commit marker.
            await this.clientInstance.send(new HeadObjectCommand({ Bucket, Key: buildS3MarkerKey(key) }), { abortSignal });
            const head = await this.clientInstance.send(new HeadObjectCommand({ Bucket, Key: key }), { abortSignal });
            if (!head.ETag) throw new Error('Missing object identity');
            // Body-bearing GET: a slow first byte is not a failure. The overall
            // deadline still bounds the stream the host consumes.
            const object = await this.clientInstance.send(new GetObjectCommand({
                Bucket, Key: key, IfMatch: head.ETag, VersionId: head.VersionId,
            }), { abortSignal, requestTimeout: S3_BODY_REQUEST_TIMEOUT_MS });
            if (!object.Body) throw new Error('Missing object body');
            try {
                return new Response(object.Body.transformToWebStream());
            } catch (error) {
                // No Response took ownership of the GET body.
                discardBody(object.Body);
                throw error;
            }
        } catch (error) {
            const notFound = isS3NotFoundError(error);
            if (!notFound) {
                logS3Diagnostic('warn', 'chat_attachment_read_failed', {
                    operation: 'readChatAttachment', workspaceId: input.workspaceId, hash: hashPrefix(input.hash),
                }, error);
            }
            throw createError({ statusCode: notFound ? 404 : 502, statusMessage: 'S3 attachment unavailable' });
        }
    }

    async presignDownload(event: H3Event, input: PresignDownloadRequest): Promise<PresignDownloadResponse> {
        void event;
        const hash = requireS3Hash(input.hash);
        const derivedKey = buildS3ObjectKey({
            keyPrefix: this.cfg.keyPrefix,
            workspaceId: input.workspaceId,
            hash: input.hash,
        });
        // A prefix may start with a space. Accept the exact S3 key before
        // applying the existing tolerance for padding around a supplied ID.
        const trimmedStorageId = input.storageId?.trim();
        if (trimmedStorageId && input.storageId !== derivedKey && trimmedStorageId !== derivedKey) {
            throw createError({ statusCode: 400, statusMessage: 'storage_id does not match expected object key' });
        }

        const key = derivedKey;
        const context = { operation: 'presignDownload', workspaceId: input.workspaceId, hash: hashPrefix(hash) };

        // The marker is the provider's commit boundary. A raw object can be
        // left behind by an interrupted upload and must never be presigned.
        // Both HEADs are metadata-only and independent, so they run in parallel;
        // the marker result still takes precedence over the blob result.
        const [markerResult, blobResult] = await Promise.allSettled([
            this.clientInstance.send(new HeadObjectCommand({
                Bucket: this.cfg.bucket,
                Key: buildS3MarkerKey(key),
            })),
            this.clientInstance.send(new HeadObjectCommand({
                Bucket: this.cfg.bucket, Key: key,
                ...(input.verifyContent ? { ChecksumMode: 'ENABLED' as const } : {}),
            })),
        ]);
        if (markerResult.status === 'rejected') {
            if (isS3NotFoundError(markerResult.reason)) {
                throw createError({ statusCode: 404, statusMessage: 'File not found' });
            }
            logS3Diagnostic('error', 'download_marker_head_failed', context, markerResult.reason);
            throw createError({ statusCode: 502, statusMessage: 'S3 object verification failed' });
        }
        if (blobResult.status === 'rejected') {
            if (isS3NotFoundError(blobResult.reason)) {
                // A committed marker without its blob is an integrity anomaly.
                logS3Diagnostic('error', 'committed_marker_without_blob', { ...context, severity: 'high' });
                throw createError({ statusCode: 404, statusMessage: 'File not found' });
            }
            logS3Diagnostic('error', 'download_blob_head_failed', context, blobResult.reason);
            throw createError({ statusCode: 502, statusMessage: 'S3 object verification failed' });
        }
        const head: HeadObjectCommandOutput = blobResult.value;

        // Presigning must remain metadata-only. Legacy MD5 downloads are
        // verified by the receiving client instead of streaming the entire
        // object through this server to issue a URL.
        let verifiedContent: PresignDownloadResponse['verifiedContent'];
        if (input.verifyContent && hash.startsWith('sha256:') &&
            Number.isSafeInteger(head.ContentLength) && head.ContentLength! >= 0 &&
            head.ChecksumSHA256 === hashToBase64Checksum(hash)) {
            verifiedContent = { hash, sizeBytes: head.ContentLength! };
        }

        const expiresIn = expiresInMsToSeconds(input.expiresInMs, this.cfg.urlTtlSeconds);
        const downloadHeaders = resolveDownloadHeaders(input);

        // No VersionId pin: buckets that grant GetObject without
        // GetObjectVersion must keep working.
        const command = new GetObjectCommand({
            Bucket: this.cfg.bucket,
            Key: key,
            ResponseContentType: downloadHeaders.mimeType,
            ResponseContentDisposition:
                `${downloadHeaders.disposition}; filename*=UTF-8''${downloadHeaders.encodedFilename}`,
        });

        const url = await getSignedUrl(this.clientInstance as S3Client, command, { expiresIn });

        return {
            ...(verifiedContent ? { verifiedContent } : {}),
            url,
            method: 'GET',
            expiresAt: this.now() + expiresIn * 1000,
            storageId: key,
        };
    }

    async commit(event: H3Event, input: unknown): Promise<void> {
        void event;
        const body = parseCommitInput(input);
        const derivedKey = buildS3ObjectKey({
            keyPrefix: this.cfg.keyPrefix,
            workspaceId: body.workspace_id,
            hash: body.hash,
        });

        // Storage ID is expected to be the object key we handed out.
        if (body.storage_id !== derivedKey) {
            throw createError({ statusCode: 400, statusMessage: 'storage_id does not match expected object key' });
        }

        const sync = this.getSyncGatewayFn();
        const supportsIntents = Boolean(sync?.reserveUploadIntent && sync.consumeUploadIntent);
        if (!supportsIntents && (sync?.reserveUploadIntent || sync?.consumeUploadIntent)) {
            throw createError({ statusCode: 503, statusMessage: 'Upload intent consumption requires sync-provider support' });
        }
        const context = { operation: 'commit', workspaceId: body.workspace_id, hash: hashPrefix(body.hash) };

        let head: HeadObjectCommandOutput;
        try {
            head = await this.clientInstance.send(
                new HeadObjectCommand({
                    Bucket: this.cfg.bucket,
                    Key: derivedKey,
                    ChecksumMode: 'ENABLED',
                })
            );
        } catch (error) {
            if (isS3NotFoundError(error)) {
                throw createError({ statusCode: 404, statusMessage: 'Uploaded file not found' });
            }
            logS3Diagnostic('warn', 'commit_head_failed', context, error);
            throw createError({ statusCode: 502, statusMessage: 'S3 HEAD failed' });
        }

        const expectedSize = body.size_bytes;

        if (typeof head.ContentLength !== 'number') {
            throw createError({ statusCode: 400, statusMessage: 'Uploaded object missing content length' });
        }
        if (head.ContentLength !== expectedSize) {
            throw createError({ statusCode: 400, statusMessage: 'Uploaded object size mismatch' });
        }

        const expectedMime = normalizeMime(body.mime_type);
        if (!head.ContentType) {
            throw createError({ statusCode: 400, statusMessage: 'Uploaded object missing content type' });
        }
        const actualMime = normalizeMime(head.ContentType);
        if (actualMime !== expectedMime) {
            throw createError({ statusCode: 400, statusMessage: 'Uploaded object content-type mismatch' });
        }
        const markerKey = buildS3MarkerKey(derivedKey);
        const metadata = head.Metadata ?? {};
        if (metadata['or3-workspace'] !== body.workspace_id || metadata['or3-hash'] !== body.hash) {
            throw createError({ statusCode: 400, statusMessage: 'Uploaded object does not match upload intent' });
        }
        if (metadata['or3-intent'] !== body.intent_id) {
            // Another upload of identical bytes replaced this intent's metadata.
            await this.commitConvergedDuplicate(event, body, head, expectedMime, markerKey, supportsIntents ? sync : undefined);
            return;
        }
        const intentExpiresAt = Number(metadata['or3-intent-expires']);
        // A paired sync provider distinguishes expired active reservations
        // from exact consumed receipts, which must survive publication retries.
        if (!Number.isFinite(intentExpiresAt) || (!supportsIntents && intentExpiresAt <= this.now())) {
            throw createError({ statusCode: 410, statusMessage: 'Upload intent expired' });
        }
        const validChecksum = body.hash.startsWith('md5:')
            ? await this.verifyLegacyCommit(derivedKey, body, head.ETag)
            : head.ChecksumSHA256 === hashToBase64Checksum(body.hash);
        if (!validChecksum) {
            throw createError({ statusCode: 400, statusMessage: 'Uploaded object checksum mismatch' });
        }

        // The sync provider stores an exact replay receipt. Consume before
        // publishing a marker so a rejected reservation cannot expose a blob;
        // a failed marker write can safely retry the same consumption.
        if (sync?.consumeUploadIntent) {
            await sync.consumeUploadIntent(event, {
                intentId: body.intent_id,
                workspaceId: body.workspace_id,
                hash: body.hash,
                mimeType: expectedMime,
                sizeBytes: body.size_bytes,
                storageId: body.storage_id,
            });
        }

        const payload = JSON.stringify(
            {
                workspace_id: body.workspace_id,
                hash: body.hash,
                storage_id: body.storage_id,
                committed_at: new Date(this.now()).toISOString(),
                mime_type: body.mime_type,
                size_bytes: body.size_bytes,
                etag: head.ETag,
                intent_id: body.intent_id,
            },
            null,
            0
        );

        try {
            await this.clientInstance.send(
                new PutObjectCommand({
                    Bucket: this.cfg.bucket,
                    Key: markerKey,
                    Body: payload,
                    ContentType: 'application/json',
                    ContentLength: Buffer.byteLength(payload),
                    ChecksumSHA256: createHash('sha256').update(payload).digest('base64'),
                    IfNoneMatch: '*',
                }),
                { abortSignal: AbortSignal.timeout(MARKER_DEADLINE_MS) },
            );
        } catch (error) {
            const status = httpStatus(error);
            if (status !== 409 && status !== 412) {
                logS3Diagnostic('warn', 'commit_marker_write_failed', context, error);
                throw createError({ statusCode: 502, statusMessage: 'S3 commit marker write failed' });
            }
            let existing: { value: unknown } | null;
            try {
                existing = await this.readCommitMarker(markerKey);
            } catch (readError) {
                logS3Diagnostic('warn', 'commit_marker_verification_failed', context, readError);
                throw createError({ statusCode: 502, statusMessage: 'S3 commit marker verification failed' });
            }
            if (!existing) {
                // The conditional write saw a marker (or an in-flight write) that
                // is not readable yet. Retrying the commit is safe.
                logS3Diagnostic('warn', 'commit_marker_conflict_without_marker', { ...context, conflictStatus: status });
                throw createError({ statusCode: 503, statusMessage: 'S3 commit marker temporarily unavailable' });
            }
            if (!markerMatchesCommit(existing.value, body, expectedMime)) {
                throw createError({ statusCode: 409, statusMessage: 'Committed object metadata does not match upload' });
            }
        }
    }

    /** Two intents uploaded identical SHA-256 bytes; the later PUT's metadata
     * names the other intent. Accept only when the object-store checksum binds
     * the bytes and a matching marker already proves a verified commit. This
     * intent is still consumed so its reservation and expiry stay enforced. */
    private async commitConvergedDuplicate(
        event: H3Event,
        body: CommitInput,
        head: HeadObjectCommandOutput,
        expectedMime: string,
        markerKey: string,
        sync: IntentSyncGateway | undefined,
    ): Promise<void> {
        const mismatch = () => createError({ statusCode: 400, statusMessage: 'Uploaded object does not match upload intent' });
        if (!sync?.consumeUploadIntent || !body.hash.startsWith('sha256:') ||
            head.ContentLength !== body.size_bytes || !head.ContentType ||
            normalizeMime(head.ContentType) !== expectedMime ||
            head.ChecksumSHA256 !== hashToBase64Checksum(body.hash)) {
            throw mismatch();
        }
        let existing: { value: unknown } | null;
        try {
            existing = await this.readCommitMarker(markerKey);
        } catch (error) {
            logS3Diagnostic('warn', 'commit_marker_verification_failed', {
                operation: 'commit', workspaceId: body.workspace_id, hash: hashPrefix(body.hash),
            }, error);
            throw createError({ statusCode: 502, statusMessage: 'S3 commit marker verification failed' });
        }
        if (!existing || !markerMatchesCommit(existing.value, body, expectedMime)) throw mismatch();
        await sync.consumeUploadIntent(event, {
            intentId: body.intent_id,
            workspaceId: body.workspace_id,
            hash: body.hash,
            mimeType: expectedMime,
            sizeBytes: body.size_bytes,
            storageId: body.storage_id,
        });
    }

    async deleteObject(_event: H3Event, input: DeleteObjectRequest): Promise<void> {
        const objectKey = buildS3ObjectKey({
            keyPrefix: this.cfg.keyPrefix,
            workspaceId: input.workspaceId,
            hash: input.hash,
        });
        if (input.storageId !== undefined && input.storageId !== objectKey) {
            throw createError({
                statusCode: 400,
                statusMessage: 'storage_id does not match expected object key',
            });
        }

        // A query against a separate database cannot prevent a concurrent
        // metadata restore or reference write while an S3 object is deleted.
        const present = await Promise.all([objectKey, buildS3MarkerKey(objectKey)].map(async (key) => {
            try {
                await this.clientInstance.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
                return true;
            } catch (error) {
                if (isS3NotFoundError(error)) return false;
                throw createError({ statusCode: 502, statusMessage: 'S3 object verification failed' });
            }
        }));
        if (!present.some(Boolean)) return;
        throw createError({ statusCode: 503, statusMessage: 'Provider-owned deletion coordination is required' });
    }

    async gc(_event: H3Event, input: unknown): Promise<{
        deleted_count: number;
        status: 'disabled';
        reason: 'deletion_coordination_required';
    }> {
        parseGcInput(input);
        return { deleted_count: 0, status: 'disabled', reason: 'deletion_coordination_required' };
    }
}

export function createS3StorageGatewayAdapter(): S3StorageGatewayAdapter {
    const runtimeConfig = useRuntimeConfig();
    const diagnostics = validateS3StorageConfig(runtimeConfig);
    if (!diagnostics.isValid) {
        throw new Error(diagnostics.errors.join(' '));
    }

    const cfg = diagnostics.config;
    const adapterConfig: S3AdapterConfig = {
        endpoint: cfg.endpoint,
        region: cfg.region!,
        bucket: cfg.bucket!,
        accessKeyId: cfg.accessKeyId!,
        secretAccessKey: cfg.secretAccessKey!,
        sessionToken: cfg.sessionToken,
        forcePathStyle: cfg.forcePathStyle,
        keyPrefix: cfg.keyPrefix,
        urlTtlSeconds: cfg.urlTtlSeconds,
        requireChecksum: cfg.requireChecksum,
    };
    // The registry and admin actions build adapters repeatedly. Share one
    // keep-alive client per configuration instead of cold sockets per call.
    return new S3StorageGatewayAdapter(adapterConfig, { client: getPooledS3Client(adapterConfig) });
}
