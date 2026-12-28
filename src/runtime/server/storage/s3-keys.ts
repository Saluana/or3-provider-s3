import { createError } from 'h3';

const SAFE_WORKSPACE_ID = /^[a-zA-Z0-9_-]+$/;
const MAX_WORKSPACE_ID_LENGTH = 256;
const SHA256_HASH = /^(?:sha256:)?([0-9a-f]{64})$/;
const MD5_HASH = /^(?:md5:)?([0-9a-f]{32})$/;

export function assertValidWorkspaceId(workspaceId: string): void {
    if (!workspaceId || typeof workspaceId !== 'string' ||
        workspaceId.length > MAX_WORKSPACE_ID_LENGTH || !SAFE_WORKSPACE_ID.test(workspaceId)) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid workspace_id' });
    }
}

/** S3 reports a missing key as `NotFound` (HEAD, no body), `NoSuchKey` (GET)
 * or a bare 404 status from compatible hosts. */
export function isS3NotFoundError(error: unknown): boolean {
    const e = error as { name?: unknown; Code?: unknown; $metadata?: { httpStatusCode?: unknown } } | null | undefined;
    if (!e || typeof e !== 'object') return false;
    // A missing bucket also returns 404, but cannot establish object absence.
    if (e.name === 'NoSuchBucket' || e.Code === 'NoSuchBucket') return false;
    if (e.name === 'NotFound' || e.name === 'NoSuchKey' || e.Code === 'NoSuchKey') return true;
    return e.$metadata?.httpStatusCode === 404;
}

export function requireS3Hash(hash: string): string {
    const value = typeof hash === 'string' ? hash.trim().toLowerCase() : '';
    const sha256 = SHA256_HASH.exec(value);
    if (sha256) return `sha256:${sha256[1]}`;
    const md5 = MD5_HASH.exec(value);
    if (md5) return `md5:${md5[1]}`;
    throw createError({ statusCode: 400, statusMessage: 'Invalid hash' });
}

export function buildS3ObjectKey(input: {
    keyPrefix: string;
    workspaceId: string;
    hash: string;
}): string {
    assertValidWorkspaceId(input.workspaceId);
    const hash = requireS3Hash(input.hash);
    return `${input.keyPrefix}${input.workspaceId}/${hash}`;
}

export function buildS3MarkerKey(objectKey: string): string {
    return `${objectKey}.meta.json`;
}

export function hashToBase64Checksum(hash: string): string {
    const hex = requireS3Hash(hash).split(':')[1]!;
    return Buffer.from(hex, 'hex').toString('base64');
}

/** Unpaired UTF-16 surrogates make `encodeURIComponent` throw `URIError`. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_FILENAME_CODE_POINTS = 180;

/** A Content-Disposition filename that is always safe to percent-encode:
 * no lone surrogates, control characters or path separators, at most 180
 * code points (a surrogate pair is never split), never empty. */
export function sanitizeDownloadFilename(value: unknown): string {
    const cleaned = (typeof value === 'string' ? value : 'download')
        .replace(LONE_SURROGATE, '')
        .normalize('NFKC')
        .replace(/[\u0000-\u001f\u007f]/g, '_')
        .replace(/[\\/]+/g, '_')
        .trim()
        .replace(/^\.+$/, '');
    return Array.from(cleaned).slice(0, MAX_FILENAME_CODE_POINTS).join('') || 'download';
}

/** RFC 8187 filename* values exclude these extra characters left by encodeURIComponent. */
export function encodeDownloadFilename(value: unknown): string {
    return encodeURIComponent(sanitizeDownloadFilename(value))
        .replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
}
