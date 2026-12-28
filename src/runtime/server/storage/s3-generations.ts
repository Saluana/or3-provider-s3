/** Dormant transport: no registry, route or environment flag activates it.
 * The caller owns authentication and canonical reservation/publication. */
import { createHash, randomUUID } from 'node:crypto';
import { S3Client, GetBucketVersioningCommand, PutObjectCommand, GetObjectCommand,
    HeadObjectCommand, DeleteObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ExternalStorageGenerationCoordinatorV1 } from '~~/server/storage/gateway/generation-lifecycle';
import type { ExternalStorageGenerationUploadCoordinatorV1, ExternalStorageGenerationUploadClaimKey } from '~~/server/storage/gateway/generation-upload';
import type { DownloadPolicy } from '~~/server/utils/storage/download-policy';
import { assertValidWorkspaceId, isS3NotFoundError, requireS3Hash, sanitizeDownloadFilename } from './s3-keys';
import { S3_BODY_REQUEST_TIMEOUT_MS } from './s3-client';
import { consumeBoundedStream, discardBody, readBoundedBytes, S3StreamLimitError } from './s3-stream';

export interface S3GenerationSpec {
    workspaceId: string;
    generationId: string;
    hash: string;
    sizeBytes: number;
    mimeType: string;
}
interface Ready extends S3GenerationSpec { storageId: string; namespaceId: string; readyReceiptId: string }
export interface S3GenerationPublication extends Ready { versionId: string }
interface Retired extends Ready { claimId: string; removedVersionId: string | null }
interface Options {
    client: S3Client;
    bucket: string;
    namespaceId: string;
    keyPrefix?: string;
    enabled?: boolean;
    cleanupEnabled?: boolean;
    /** Longest wait for any response-body chunk. Defaults: 10 s for receipts,
     * 15 s for payload verification. */
    streamIdleTimeoutMs?: number;
    /** Internal: first delay between receipt readbacks after a 409 conflict. */
    conflictRetryDelayMs?: number;
}
type SendOptions = { abortSignal?: AbortSignal };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
/** Bounds every qualification call, even on a client without request timeouts. */
const PROBE_TIMEOUT_MS = 15_000;
const RECEIPT_MAX_BYTES = 4096;
const RECEIPT_IDLE_TIMEOUT_MS = 10_000;
const PAYLOAD_IDLE_TIMEOUT_MS = 15_000;
const CONFLICT_READBACK_ATTEMPTS = 3;
const status = (error: unknown) => (error as { $metadata?: { httpStatusCode?: number } } | null | undefined)?.$metadata?.httpStatusCode;
const absent = (error: unknown) => isS3NotFoundError(error);
const exists = (error: unknown) => status(error) === 412;
/** `409 ConditionalRequestConflict`: a concurrent conditional write is in
 * flight. The winner may not be readable yet. */
const conflicted = (error: unknown) => status(error) === 409;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const probe = (): SendOptions => ({ abortSignal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
function canonicalHash(value: string): string {
    const hash = requireS3Hash(value);
    if (!hash.startsWith('sha256:')) throw new Error('Immutable generations require SHA-256');
    return hash;
}
function immutableVersion(value: { VersionId?: string }): string {
    if (typeof value.VersionId !== 'string' || !value.VersionId || value.VersionId === 'null') throw new Error('Immutable S3 version unavailable');
    return value.VersionId;
}
function lifetime(seconds: number): number {
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 900) throw new Error('Invalid generation credential lifetime');
    return seconds;
}

export class S3GenerationStore {
    readonly namespaceId: string;
    private readonly prefix: string;
    private qualification?: Promise<void>;
    constructor(private readonly options: Options) {
        if (!uuid.test(options.namespaceId)) throw new Error('Invalid generation namespace');
        this.namespaceId = options.namespaceId;
        const prefix = options.keyPrefix ?? '';
        if (!/^[a-zA-Z0-9/_-]*$/.test(prefix) || prefix.startsWith('/')) throw new Error('Invalid generation prefix');
        this.prefix = `${prefix.replace(/\/*$/, '')}${prefix ? '/' : ''}or3-generations-v1/${this.namespaceId}/`;
    }
    private enabled(cleanup = false): void {
        if (this.options.enabled !== true || (cleanup && this.options.cleanupEnabled !== true)) throw new Error('S3 generations or cleanup are disabled');
    }
    private spec(input: S3GenerationSpec): S3GenerationSpec {
        assertValidWorkspaceId(input.workspaceId);
        if (!uuid.test(input.generationId)) throw new Error('Invalid generation identity');
        if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0 || input.sizeBytes > 1024 ** 3) throw new Error('Invalid generation size');
        if (typeof input.mimeType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(input.mimeType)) throw new Error('Invalid generation MIME');
        return { workspaceId: input.workspaceId, generationId: input.generationId, hash: canonicalHash(input.hash), sizeBytes: input.sizeBytes, mimeType: input.mimeType };
    }
    storageId(input: S3GenerationSpec): string {
        const value = this.spec(input);
        return `${this.prefix}${encodeURIComponent(value.workspaceId)}/${value.generationId}/${value.hash.slice(7)}`;
    }
    async resolveStorageId(storageId: string, workspaceId: string, hash: string, sizeBytes: number, mimeType: string): Promise<S3GenerationSpec> {
        const prefix = `${this.prefix}${encodeURIComponent(workspaceId)}/`;
        if (!storageId.startsWith(prefix)) throw new Error('Foreign generation target');
        const generationId = storageId.slice(prefix.length).split('/')[0]!;
        const spec = this.spec({ workspaceId, generationId, hash, sizeBytes, mimeType });
        if (this.storageId(spec) !== storageId) throw new Error('Generation target mismatch');
        return spec;
    }
    private metadata(spec: S3GenerationSpec, kind: 'payload' | 'retired'): Record<string, string> {
        return { 'or3-kind': kind, 'or3-namespace': this.namespaceId, 'or3-generation': spec.generationId,
            'or3-hash': spec.hash, 'or3-workspace': spec.workspaceId };
    }
    private matchesHead(spec: S3GenerationSpec, value: HeadObjectCommandOutput, kind: 'payload' | 'retired'): void {
        for (const [key, expected] of Object.entries(this.metadata(spec, kind))) {
            if (value.Metadata?.[key] !== expected) throw new Error('Generation object binding mismatch');
        }
        immutableVersion(value);
        if (kind === 'payload' && (value.ContentLength !== spec.sizeBytes || value.ContentType !== spec.mimeType)) throw new Error('Generation object metadata mismatch');
    }
    private matchesReady(spec: S3GenerationSpec, value: Ready): void {
        if (value.namespaceId !== this.namespaceId || value.storageId !== this.storageId(spec) ||
            value.workspaceId !== spec.workspaceId || value.generationId !== spec.generationId || value.hash !== spec.hash ||
            value.sizeBytes !== spec.sizeBytes || value.mimeType !== spec.mimeType || !uuid.test(value.readyReceiptId)) throw new Error('Generation receipt mismatch');
    }
    private matchesPublication(spec: S3GenerationSpec, value: S3GenerationPublication): void {
        this.matchesReady(spec, value);
        if (typeof value.versionId !== 'string' || !value.versionId || value.versionId === 'null') throw new Error('Unversioned publication');
    }
    private async head(key: string, versionId?: string, options?: SendOptions): Promise<HeadObjectCommandOutput | null> {
        try { return await this.options.client.send(new HeadObjectCommand({ Bucket: this.options.bucket, Key: key, VersionId: versionId }), options); }
        catch (error) { if (absent(error)) return null; throw error; }
    }
    private async readJson<T>(key: string, options?: SendOptions): Promise<T | null> {
        let response;
        try { response = await this.options.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: key }), options); }
        catch (error) { if (absent(error)) return null; throw error; }
        const body = response.Body;
        if (!body) throw new Error('Missing generation receipt body');
        if ((response.ContentLength ?? Infinity) > RECEIPT_MAX_BYTES) {
            discardBody(body);
            throw new Error('Oversized generation receipt');
        }
        let bytes: Buffer;
        try {
            bytes = await readBoundedBytes(body, {
                maxBytes: RECEIPT_MAX_BYTES,
                idleTimeoutMs: this.options.streamIdleTimeoutMs ?? RECEIPT_IDLE_TIMEOUT_MS,
                signal: options?.abortSignal,
            });
        } catch (error) {
            if (error instanceof S3StreamLimitError) throw new Error('Oversized generation receipt');
            throw error;
        }
        const value = JSON.parse(bytes.toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Malformed generation receipt');
        return value as T;
    }
    /** After a lost conditional-write race, read the winner. A 409 means the
     * winner may still be in flight, so allow a short bounded wait. */
    private async readReceipt<T>(key: string, afterConflict: boolean): Promise<T | null> {
        let value = await this.readJson<T>(key);
        const base = this.options.conflictRetryDelayMs ?? 100;
        for (let attempt = 1; value === null && afterConflict && attempt < CONFLICT_READBACK_ATTEMPTS; attempt++) {
            await delay(base * 2 ** (attempt - 1));
            value = await this.readJson<T>(key);
        }
        return value;
    }
    private async putJson(key: string, body: object, conditional = true, metadata?: Record<string, string>, options?: SendOptions) {
        const bytes = Buffer.from(JSON.stringify(body));
        return this.options.client.send(new PutObjectCommand({ Bucket: this.options.bucket, Key: key, Body: bytes,
            ContentType: 'application/json', ContentLength: bytes.length, Metadata: metadata,
            ChecksumSHA256: createHash('sha256').update(bytes).digest('base64'), ...(conditional ? { IfNoneMatch: '*' } : {}) }), options);
    }
    private async supported(): Promise<void> {
        this.enabled();
        const versioning = await this.options.client.send(new GetBucketVersioningCommand({ Bucket: this.options.bucket }), probe());
        if (versioning.Status !== 'Enabled') throw new Error('S3 generations require preconfigured bucket versioning');
        // Verify conditional semantics instead of trusting a compatibility label.
        // Retain this tiny private probe; it is not a user object or cleanup authority.
        if (!this.qualification) {
            const qualification = this.qualify();
            this.qualification = qualification;
            // A transient failure must not poison every later call.
            qualification.catch(() => { if (this.qualification === qualification) this.qualification = undefined; });
        }
        await this.qualification;
    }
    private async qualify(): Promise<void> {
        const key = `${this.prefix}protocol-${randomUUID()}.json`;
        try { immutableVersion(await this.putJson(key, { namespaceId: this.namespaceId }, true, undefined, probe())); }
        catch (error) {
            if (!exists(error)) throw error;
            // Only an SDK retry after a lost acknowledgement can find this
            // fresh random key. Prove the stored object is ours and versioned.
            const written = await this.readJson<{ namespaceId?: unknown }>(key, probe());
            if (!written || written.namespaceId !== this.namespaceId) throw new Error('S3 conditional create probe is inconsistent');
            const head = await this.head(key, undefined, probe());
            if (!head) throw new Error('S3 conditional create probe is inconsistent');
            immutableVersion(head);
        }
        // The overwrite must be rejected with exactly 412, never 409 or success.
        try { await this.putJson(key, { overwritten: true }, true, undefined, probe()); }
        catch (error) { if (exists(error)) return; throw error; }
        throw new Error('S3 conditional create is unsupported');
    }
    async allocate(input: S3GenerationSpec): Promise<Ready> {
        this.enabled(); const spec = this.spec(input); await this.supported();
        const storageId = this.storageId(spec);
        const value: Ready = { ...spec, storageId, namespaceId: this.namespaceId, readyReceiptId: randomUUID() };
        let conflict = false;
        try { immutableVersion(await this.putJson(storageId + '.ready.json', value)); }
        catch (error) { if (!exists(error) && !conflicted(error)) throw error; conflict = conflicted(error); }
        const ready = await this.readReceipt<Ready>(storageId + '.ready.json', conflict);
        if (!ready) throw new Error('Generation readiness is missing');
        this.matchesReady(spec, ready);
        const head = await this.head(storageId);
        if (head?.Metadata?.['or3-kind'] === 'retired') throw new Error('Generation is retired');
        return ready;
    }
    async inspectAllocation(input: S3GenerationSpec): Promise<Ready | null> {
        this.enabled(); const spec = this.spec(input);
        const ready = await this.readJson<Ready>(this.storageId(spec) + '.ready.json');
        if (ready) this.matchesReady(spec, ready);
        return ready;
    }
    private async ready(spec: S3GenerationSpec): Promise<Ready> {
        const ready = await this.readJson<Ready>(this.storageId(spec) + '.ready.json');
        if (!ready) throw new Error('Generation is not allocated');
        this.matchesReady(spec, ready); return ready;
    }
    async presignUpload(input: S3GenerationSpec, seconds: number): Promise<{ url: string; headers: Record<string, string> }> {
        this.enabled(); const spec = this.spec(input); lifetime(seconds); await this.supported(); await this.ready(spec);
        const headers: Record<string, string> = { 'content-type': spec.mimeType, 'if-none-match': '*',
            'x-amz-checksum-sha256': Buffer.from(spec.hash.slice(7), 'hex').toString('base64') };
        const metadata = this.metadata(spec, 'payload');
        for (const [key, value] of Object.entries(metadata)) headers[`x-amz-meta-${key}`] = value;
        const url = await getSignedUrl(this.options.client, new PutObjectCommand({ Bucket: this.options.bucket, Key: this.storageId(spec),
            ContentType: spec.mimeType, ContentLength: spec.sizeBytes, ChecksumSHA256: headers['x-amz-checksum-sha256'], Metadata: metadata, IfNoneMatch: '*' }),
        { expiresIn: seconds, unhoistableHeaders: new Set(Object.keys(headers)), signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']) });
        return { url, headers };
    }
    private async verifyVersion(spec: S3GenerationSpec, versionId: string): Promise<void> {
        // Payload bytes: a slow first byte is not a failure (the client's 5 s
        // metadata timeout would kill and retry the whole read).
        const response = await this.options.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: this.storageId(spec), VersionId: versionId }),
            { requestTimeout: S3_BODY_REQUEST_TIMEOUT_MS });
        const body = response.Body;
        if (!body) throw new Error('Missing generation bytes');
        if (response.VersionId !== versionId || response.ContentLength !== spec.sizeBytes) {
            discardBody(body);
            throw new Error('Generation version mismatch');
        }
        const hash = createHash('sha256');
        let size: number;
        try {
            size = await consumeBoundedStream(body, {
                maxBytes: spec.sizeBytes,
                idleTimeoutMs: this.options.streamIdleTimeoutMs ?? PAYLOAD_IDLE_TIMEOUT_MS,
                onChunk: (chunk) => { hash.update(chunk); },
            });
        } catch (error) {
            if (error instanceof S3StreamLimitError) throw new Error('Generation exceeds reserved size');
            throw error;
        }
        if (size !== spec.sizeBytes || `sha256:${hash.digest('hex')}` !== spec.hash) throw new Error('Generation content verification failed');
    }
    async verifyPublication(input: S3GenerationSpec): Promise<S3GenerationPublication> {
        this.enabled(); const spec = this.spec(input); await this.supported();
        const ready = await this.ready(spec);
        const current = await this.head(ready.storageId);
        if (!current) throw Object.assign(new Error('Generation bytes are missing'), { code: 'ERR_GENERATION_BYTES_MISSING' });
        this.matchesHead(spec, current, 'payload');
        let publication = await this.readJson<S3GenerationPublication>(ready.storageId + '.published.json');
        let verifiedVersion: string | undefined;
        if (!publication) {
            const proposed: S3GenerationPublication = { ...ready, versionId: immutableVersion(current) };
            await this.verifyVersion(spec, proposed.versionId);
            verifiedVersion = proposed.versionId;
            let conflict = false;
            try { immutableVersion(await this.putJson(ready.storageId + '.published.json', proposed)); }
            catch (error) { if (!exists(error) && !conflicted(error)) throw error; conflict = conflicted(error); }
            publication = await this.readReceipt<S3GenerationPublication>(ready.storageId + '.published.json', conflict);
        }
        if (!publication) throw new Error('Generation publication missing');
        this.matchesPublication(spec, publication);
        if (publication.readyReceiptId !== ready.readyReceiptId) throw new Error('Generation readiness changed');
        if (publication.versionId !== verifiedVersion) await this.verifyVersion(spec, publication.versionId);
        return publication;
    }
    async presignDownload(input: S3GenerationSpec, seconds: number, policy?: DownloadPolicy): Promise<string> {
        this.enabled(); const spec = this.spec(input); lifetime(seconds);
        // Read-only: a publication receipt exists only after a qualified write
        // path, and the exact immutable version is re-proved below. Writers
        // (allocate/presignUpload/verifyPublication/retire) still re-qualify.
        const storageId = this.storageId(spec);
        const [publicationResult, currentResult] = await Promise.allSettled([
            this.readJson<S3GenerationPublication>(storageId + '.published.json'),
            this.head(storageId),
        ]);
        if (publicationResult.status === 'rejected') throw publicationResult.reason;
        const publication = publicationResult.value;
        if (!publication) throw new Error('Generation publication missing');
        this.matchesPublication(spec, publication);
        if (currentResult.status === 'rejected') throw currentResult.reason;
        const current = currentResult.value;
        if (!current) throw new Error('Generation bytes missing');
        this.matchesHead(spec, current, 'payload');
        // The current HEAD already proves the published version when they match.
        if (immutableVersion(current) !== publication.versionId) {
            const exact = await this.head(publication.storageId, publication.versionId);
            if (!exact || immutableVersion(exact) !== publication.versionId) throw new Error('Generation version unavailable');
        }
        return getSignedUrl(this.options.client, new GetObjectCommand({ Bucket: this.options.bucket, Key: publication.storageId,
            VersionId: publication.versionId, ResponseContentType: policy?.mimeType ?? 'application/octet-stream',
            ResponseContentDisposition: policy ? `${policy.disposition}; filename*=UTF-8''${encodeURIComponent(sanitizeDownloadFilename(policy.filename))}` : 'attachment' }), { expiresIn: seconds });
    }
    private async retire(spec: S3GenerationSpec, claimId: string, expectedVersion?: string): Promise<void> {
        await this.supported(); const ready = await this.ready(spec);
        // After a 409 the winner's HEAD can become visible before its GET.
        let sawConflict = false;
        for (let attempt = 0; attempt < 3; attempt++) {
            const current = await this.head(ready.storageId);
            let retired: Retired;
            if (current?.Metadata?.['or3-kind'] === 'retired') {
                this.matchesHead(spec, current, 'retired');
                const receipt = await this.readReceipt<Retired>(ready.storageId, sawConflict);
                if (!receipt) throw new Error('Retirement receipt missing');
                retired = receipt;
            } else {
                if (current) this.matchesHead(spec, current, 'payload');
                const removedVersionId = current ? immutableVersion(current) : expectedVersion ?? null;
                if (expectedVersion && removedVersionId !== expectedVersion) throw new Error('Claimed version mismatch');
                retired = { ...ready, claimId, removedVersionId };
                // Only server cleanup can overwrite a managed key. All upload
                // credentials require absence, so this non-delete-marker object
                // permanently prevents a delayed uploader recreating its payload.
                try { immutableVersion(await this.putJson(ready.storageId, retired, current === null, this.metadata(spec, 'retired'))); }
                catch (error) {
                    if (exists(error)) continue;
                    // Let the in-flight winner become visible before re-reading.
                    if (conflicted(error)) {
                        sawConflict = true;
                        await delay((this.options.conflictRetryDelayMs ?? 100) * 2 ** attempt);
                        continue;
                    }
                    throw error;
                }
            }
            this.matchesReady(spec, retired);
            if (retired.readyReceiptId !== ready.readyReceiptId || retired.claimId !== claimId ||
                (expectedVersion && retired.removedVersionId !== expectedVersion) ||
                (retired.removedVersionId !== null && (!retired.removedVersionId || retired.removedVersionId === 'null'))) throw new Error('Retirement claim mismatch');
            if (retired.removedVersionId) {
                await this.options.client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key: ready.storageId, VersionId: retired.removedVersionId }));
                if (await this.head(ready.storageId, retired.removedVersionId)) throw new Error('Claimed version removal is unconfirmed');
            }
            const durable = await this.readReceipt<Retired>(ready.storageId, sawConflict);
            if (!durable || durable.claimId !== claimId || durable.removedVersionId !== retired.removedVersionId) throw new Error('Permanent upload fence missing');
            this.matchesReady(spec, durable);
            return;
        }
        throw new Error('Generation retirement is contended');
    }
    async removeGeneration(input: S3GenerationSpec, claimId: string, coordinator: ExternalStorageGenerationCoordinatorV1): Promise<void> {
        this.enabled(true); const spec = this.spec(input);
        if (coordinator.version !== 1 || coordinator.storageProviderId !== 's3') throw new Error('Unsupported generation coordinator');
        const claim = await coordinator.getGeneration(spec);
        if (!claim || !['claimed', 'deleted'].includes(claim.state) || claim.claimId !== claimId ||
            claim.workspaceId !== spec.workspaceId || canonicalHash(claim.hash) !== spec.hash || claim.generationId !== spec.generationId ||
            claim.storageId !== this.storageId(spec) || claim.sizeBytes !== spec.sizeBytes) throw new Error('Durable generation claim required');
        const publication = await this.readJson<S3GenerationPublication>(claim.storageId + '.published.json');
        if (!publication) throw new Error('Claimed publication missing');
        this.matchesPublication(spec, publication);
        await this.retire(spec, claimId, publication.versionId);
    }
    async removeAbandoned(input: S3GenerationSpec, key: ExternalStorageGenerationUploadClaimKey, coordinator: ExternalStorageGenerationUploadCoordinatorV1): Promise<void> {
        this.enabled(true); const spec = this.spec(input);
        if (coordinator.version !== 1 || coordinator.uploadVersion !== 1 || coordinator.storageProviderId !== 's3') throw new Error('Unsupported generation coordinator');
        const claim = await coordinator.getGenerationUploadClaim(key);
        if (!claim || !['abandon_claimed', 'abandoned'].includes(claim.state) || claim.claimId !== key.claimId ||
            claim.workspaceId !== spec.workspaceId || canonicalHash(claim.hash) !== spec.hash || claim.generationId !== spec.generationId ||
            claim.storageId !== this.storageId(spec) || claim.namespaceId !== this.namespaceId || claim.sizeBytes !== spec.sizeBytes) throw new Error('Durable abandonment claim required');
        const ready = await this.ready(spec);
        if (claim.readyReceiptId !== ready.readyReceiptId) throw new Error('Abandonment readiness mismatch');
        await this.retire(spec, key.claimId);
    }
}
