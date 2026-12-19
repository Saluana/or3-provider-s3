/** Hardened, pooled S3 transport. Imports only `@aws-sdk/*` and Node built-ins
 * so installed hosts can inline adapters without resolving Nuxt aliases. */
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';

export interface S3TransportConfig {
    endpoint?: string;
    region: string;
    forcePathStyle: boolean;
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    /** TCP/TLS connect bound. Default 2 s. */
    connectionTimeoutMs?: number;
    /** Time to response headers for each attempt. Default 5 s. Body-bearing
     * calls raise it per call with `client.send(command, { requestTimeout })`.
     * It also bounds each gap between response-body chunks; error bodies use
     * at most 5 s. */
    requestTimeoutMs?: number;
    /** SDK attempts per operation, including the first. Default 3. */
    maxAttempts?: number;
}

export const S3_CONNECTION_TIMEOUT_MS = 2_000;
export const S3_REQUEST_TIMEOUT_MS = 5_000;
/** Time to first byte for calls that send or return object bytes. */
export const S3_BODY_REQUEST_TIMEOUT_MS = 15_000;
/** Longest wait for the next chunk of an error (status >= 400) body. These are
 * small XML documents the SDK parses inside `send()`. */
export const S3_ERROR_BODY_IDLE_TIMEOUT_MS = 5_000;
export const S3_MAX_ATTEMPTS = 3;
const AGENT_OPTIONS = { keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 256, maxFreeSockets: 64 } as const;
const MAX_POOLED_CLIENTS = 8;
/** Evicted clients may still have requests in flight; destroy them later. */
const EVICTED_CLIENT_GRACE_MS = 120_000;

type Destroyable = { destroy?: () => void };

function resolved(config: S3TransportConfig) {
    return {
        endpoint: config.endpoint || undefined,
        region: config.region,
        forcePathStyle: config.forcePathStyle === true,
        connectionTimeoutMs: config.connectionTimeoutMs ?? S3_CONNECTION_TIMEOUT_MS,
        requestTimeoutMs: config.requestTimeoutMs ?? S3_REQUEST_TIMEOUT_MS,
        maxAttempts: config.maxAttempts ?? S3_MAX_ATTEMPTS,
    };
}

type HandlerOptions = { requestTimeout?: number } | undefined;
type HandlerResult = { response?: { statusCode?: number; body?: unknown } };
type Handle = (request: unknown, options?: HandlerOptions) => Promise<HandlerResult>;
type ReadableInternals = Readable & {
    _read(size: number): void;
    _readableState?: { ended?: boolean };
    complete?: boolean;
};

const ignoreError = () => {};

function bodyIdleTimeoutMs(statusCode: number | undefined, requestTimeoutMs: number | undefined): number | undefined {
    const base = typeof requestTimeoutMs === 'number' && Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
        ? requestTimeoutMs : undefined;
    if ((statusCode ?? 0) >= 400) return Math.min(S3_ERROR_BODY_IDLE_TIMEOUT_MS, base ?? Infinity);
    return base;
}

/** Destroys a response body whose host stops sending while there is room to
 * receive. The timer runs from a read request (`_read`, or headers arriving
 * with buffer space) until the next `push`, so a slow reader applying backpressure never
 * counts as a stall. No 'data' listener is added: that would switch the body
 * into flowing mode and drop bytes before the SDK or the caller reads them.
 * The error is the SDK's own retryable shape (`TimeoutError`, `ETIMEDOUT`). */
function watchResponseBody(body: Readable, idleMs: number): void {
    const stream = body as ReadableInternals;
    if (stream.destroyed || stream.complete === true || stream._readableState?.ended === true) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disarm = () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
    };
    const arm = () => {
        if (timer || stream.destroyed) return;
        timer = setTimeout(() => {
            timer = undefined;
            if (stream.destroyed) return;
            // The body may have no reader yet; this must never be uncaught.
            stream.on('error', ignoreError);
            stream.destroy(Object.assign(new Error(`S3 response body idle for ${idleMs} ms`), {
                name: 'TimeoutError', code: 'ETIMEDOUT',
            }));
        }, idleMs);
        timer.unref?.();
    };
    const read = stream._read;
    const push = stream.push;
    stream._read = function (this: Readable, size: number) {
        arm();
        return read.call(this, size);
    };
    stream.push = function (this: Readable, ...args: Parameters<Readable['push']>) {
        disarm();
        return push.apply(this, args);
    };
    stream.once('end', disarm);
    stream.once('close', disarm);
    // Headers arrived; the body has not. Wait for it unless the buffer is full.
    if (stream.readableLength < stream.readableHighWaterMark) arm();
}

/** Bounds every response body, including those parsed inside `send()`, where
 * no caller watchdog can reach. Wraps the SDK-created handler instance, so no
 * Smithy package is imported directly. */
function guardResponseBodies(client: S3Client, defaultRequestTimeoutMs: number): void {
    // Optional chaining tolerates test doubles without a resolved config.
    const handler = (client as { config?: { requestHandler?: unknown } }).config?.requestHandler as { handle?: Handle } | undefined;
    const handle = handler?.handle;
    if (!handler || typeof handle !== 'function') return;
    handler.handle = async (request, handlerOptions) => {
        const result = await handle.call(handler, request, handlerOptions);
        const response = result?.response;
        const idleMs = bodyIdleTimeoutMs(response?.statusCode, handlerOptions?.requestTimeout ?? defaultRequestTimeoutMs);
        if (idleMs !== undefined && response?.body instanceof Readable) watchResponseBody(response.body, idleMs);
        return result;
    };
    // Checksum validation can wrap the raw IncomingMessage in another
    // Readable. It forwards transport failures, including the watchdog, even
    // before the caller starts reading. Observe that stream too. Its readers
    // still receive the original failure and checksum validation stays active.
    client.middlewareStack.add((next) => async (args) => {
        const result = await next(args);
        const body = (result.output as { Body?: unknown } | undefined)?.Body;
        if (body instanceof Readable) body.on('error', ignoreError);
        return result;
    }, { step: 'deserialize', priority: 'high', name: 'observeS3BodyErrors' });
}

/** Builds a client whose HTTP and HTTPS agents exist before the first request.
 * Supplying an explicit `http.Agent` prevents Smithy's lazy agent provider from
 * creating one agent per concurrent cold request (each with its own sockets). */
export function createHardenedS3Client(config: S3TransportConfig): S3Client {
    const options = resolved(config);
    const httpAgent = new HttpAgent(AGENT_OPTIONS);
    const httpsAgent = new HttpsAgent(AGENT_OPTIONS);
    const clientConfig: S3ClientConfig = {
        region: options.region,
        endpoint: options.endpoint,
        forcePathStyle: options.forcePathStyle,
        // Bound individual calls so a stalled commit can retry inside the
        // host's 60-second deadline without re-uploading the blob.
        maxAttempts: options.maxAttempts,
        retryMode: 'standard',
        requestHandler: {
            connectionTimeout: options.connectionTimeoutMs,
            requestTimeout: options.requestTimeoutMs,
            throwOnRequestTimeout: true,
            httpAgent,
            httpsAgent,
        },
        // The caller supplies the checksum. Do not invent CRC32 for the
        // presigner's absent Body when a legacy upload uses Content-MD5.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        credentials: {
            accessKeyId: config.accessKeyId,
            secretAccessKey: config.secretAccessKey,
            sessionToken: config.sessionToken,
        },
    };
    const client = new S3Client(clientConfig);
    guardResponseBodies(client, options.requestTimeoutMs);
    return client;
}

function digest(value: string | undefined): string {
    return value === undefined ? '' : createHash('sha256').update(value, 'utf8').digest('hex');
}

/** One-way identity for a transport configuration. Secrets are hashed before
 * they are combined, and only the combined digest is retained. */
export function s3ClientFingerprint(config: S3TransportConfig): string {
    const options = resolved(config);
    return digest(JSON.stringify([
        options.endpoint ?? null, options.region, options.forcePathStyle, config.accessKeyId,
        digest(config.secretAccessKey), digest(config.sessionToken),
        options.connectionTimeoutMs, options.requestTimeoutMs, options.maxAttempts,
    ]));
}

const pool = new Map<string, S3Client>();
const retiring = new Map<S3Client, ReturnType<typeof setTimeout>>();

function destroyClient(client: S3Client): void {
    try { (client as Destroyable).destroy?.(); } catch { /* Test doubles and closed clients. */ }
}

function retire(client: S3Client): void {
    const timer = setTimeout(() => {
        retiring.delete(client);
        destroyClient(client);
    }, EVICTED_CLIENT_GRACE_MS);
    timer.unref?.();
    retiring.set(client, timer);
}

/** Returns a shared client for identical configurations. Callers must not
 * destroy it; use `destroyPooledS3Clients()` at shutdown or in tests. */
export function getPooledS3Client(config: S3TransportConfig): S3Client {
    const key = s3ClientFingerprint(config);
    const existing = pool.get(key);
    if (existing) {
        // Refresh recency so the active configuration is evicted last.
        pool.delete(key);
        pool.set(key, existing);
        return existing;
    }
    const client = createHardenedS3Client(config);
    pool.set(key, client);
    while (pool.size > MAX_POOLED_CLIENTS) {
        const [oldestKey, oldest] = pool.entries().next().value as [string, S3Client];
        pool.delete(oldestKey);
        retire(oldest);
    }
    return client;
}

export function pooledS3ClientCount(): number {
    return pool.size;
}

export function destroyPooledS3Clients(): void {
    for (const client of pool.values()) destroyClient(client);
    pool.clear();
    for (const [client, timer] of retiring) {
        clearTimeout(timer);
        destroyClient(client);
    }
    retiring.clear();
}

/** Safe, structured diagnostics: never messages, URLs, keys or credentials. */
export function describeS3Error(error: unknown): Record<string, string | number> {
    const e = error as {
        name?: unknown; code?: unknown; Code?: unknown;
        $metadata?: { httpStatusCode?: unknown; requestId?: unknown; attempts?: unknown };
    } | null | undefined;
    const fields: Record<string, string | number> = {};
    if (!e || typeof e !== 'object') return fields;
    const safe = (value: unknown) => typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value) ? value : undefined;
    const name = safe(e.name);
    const code = safe(e.code) ?? safe(e.Code);
    const requestId = safe(e.$metadata?.requestId);
    if (name) fields.errorName = name;
    if (code) fields.errorCode = code;
    if (typeof e.$metadata?.httpStatusCode === 'number') fields.httpStatusCode = e.$metadata.httpStatusCode;
    if (typeof e.$metadata?.attempts === 'number') fields.attempts = e.$metadata.attempts;
    if (requestId) fields.requestId = requestId;
    return fields;
}

/** Hash identity safe for logs: algorithm plus a short prefix. */
export function hashPrefix(hash: string): string {
    const separator = hash.indexOf(':');
    return separator > 0 ? hash.slice(0, separator + 13) : hash.slice(0, 12);
}

export function logS3Diagnostic(
    level: 'warn' | 'error',
    event: string,
    fields: Record<string, string | number | boolean | undefined>,
    error?: unknown,
): void {
    const payload: Record<string, string | number | boolean> = { event };
    for (const [key, value] of Object.entries(fields)) if (value !== undefined) payload[key] = value;
    if (error !== undefined) Object.assign(payload, describeS3Error(error));
    const line = `[or3-provider-s3] ${event} ${JSON.stringify(payload)}`;
    if (level === 'error') console.error(line);
    else console.warn(line);
}
