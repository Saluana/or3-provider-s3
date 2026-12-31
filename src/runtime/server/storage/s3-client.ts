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
    /** Whole `client.send()` deadline across all SDK attempts. Default and
     * maximum configured value 30 s; a longer per-call request timeout raises
     * the deadline for an intentional upload. */
    operationTimeoutMs?: number;
    /** SDK attempts per operation, including the first. Default 3. */
    maxAttempts?: number;
}

export const S3_CONNECTION_TIMEOUT_MS = 2_000;
export const S3_REQUEST_TIMEOUT_MS = 5_000;
/** Time to first byte for calls that send or return object bytes. */
export const S3_BODY_REQUEST_TIMEOUT_MS = 15_000;
/** Whole-operation bound for SDK calls that do not supply a shorter signal. */
export const S3_OPERATION_TIMEOUT_MS = 30_000;
/** Longest wait for the next chunk of an error (status >= 400) body. These are
 * small XML documents the SDK parses inside `send()`. */
export const S3_ERROR_BODY_IDLE_TIMEOUT_MS = 5_000;
/** S3 error documents are small; this leaves ample room for compatible peers. */
export const S3_ERROR_RESPONSE_MAX_BYTES = 1024 * 1024;
/** A legal 1,000-key page with 1,024-byte, XML-escaped keys remains below this
 * raw limit, while an endpoint cannot make the SDK collect arbitrary XML. */
export const S3_XML_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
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
        operationTimeoutMs: typeof config.operationTimeoutMs === 'number' && Number.isFinite(config.operationTimeoutMs) && config.operationTimeoutMs > 0
            ? Math.min(config.operationTimeoutMs, S3_OPERATION_TIMEOUT_MS) : S3_OPERATION_TIMEOUT_MS,
        maxAttempts: config.maxAttempts ?? S3_MAX_ATTEMPTS,
    };
}

type HandlerOptions = { requestTimeout?: number } | undefined;
type HandlerRequest = { method?: unknown; query?: Record<string, unknown> };
type HandlerResult = { response?: { statusCode?: number; headers?: Record<string, string>; body?: unknown } };
type Handle = (request: unknown, options?: HandlerOptions) => Promise<HandlerResult>;
type SendOptions = { abortSignal?: AbortSignal; requestTimeout?: number; [key: string]: unknown };
type SendCallback = (...args: unknown[]) => void;
type Send = (command: unknown, optionsOrCallback?: SendOptions | SendCallback, callback?: SendCallback) => unknown;
type ReadableInternals = Readable & {
    _read(size: number): void;
    _readableState?: { ended?: boolean };
    complete?: boolean;
};

const ignoreError = () => {};

function operationDeadlineMs(defaultMs: number, requestTimeoutMs: unknown): number {
    return typeof requestTimeoutMs === 'number' && Number.isFinite(requestTimeoutMs) && requestTimeoutMs > defaultMs
        ? requestTimeoutMs : defaultMs;
}

/** Gives every SDK operation one wall-clock budget across retries. Caller
 * signals remain authoritative through a combined signal. The timer ends when
 * `send()` settles, so successful streamed GetObject bodies retain their
 * caller-owned size and streaming policies. */
function guardOperationDeadline(client: S3Client, defaultMs: number): void {
    const send = client.send.bind(client) as Send;
    (client as unknown as { send: Send }).send = (command, optionsOrCallback, callback) => {
        const suppliedCallback = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
        const options = typeof optionsOrCallback === 'object' && optionsOrCallback !== null ? optionsOrCallback : {};
        const deadlineMs = operationDeadlineMs(defaultMs, options.requestTimeout);
        const controller = new AbortController();
        const timer = setTimeout(() => {
            controller.abort(Object.assign(new Error(`S3 operation exceeded ${deadlineMs} ms`), {
                name: 'TimeoutError', code: 'ETIMEDOUT',
            }));
        }, deadlineMs);
        timer.unref?.();
        const abortSignal = options.abortSignal
            ? AbortSignal.any([options.abortSignal, controller.signal])
            : controller.signal;
        // The SDK's retry sleep ignores abort until the next attempt. Settle
        // both send overloads directly on abort while the transport winds down.
        const { promise, resolve, reject } = Promise.withResolvers<unknown>();
        const onAbort = () => reject(abortSignal.reason);
        const cleanup = () => {
            clearTimeout(timer);
            abortSignal.removeEventListener('abort', onAbort);
        };
        if (abortSignal.aborted) onAbort();
        else {
            abortSignal.addEventListener('abort', onAbort, { once: true });
            try {
                const result = send(command, { ...options, abortSignal });
                void Promise.resolve(result).then(output => {
                    if (abortSignal.aborted) {
                        // A late successful GET no longer has a reader.
                        const body = (output as { Body?: unknown } | undefined)?.Body;
                        if (body instanceof Readable) body.destroy();
                    } else resolve(output);
                }, reject);
            } catch (error) {
                cleanup();
                throw error;
            }
        }
        const guarded = promise.finally(cleanup);
        if (!suppliedCallback) return guarded;
        // Match Smithy's callback convention, including its void return.
        void guarded.then(output => suppliedCallback(null, output), error => suppliedCallback(error)).catch(ignoreError);
    };
}

function bodyIdleTimeoutMs(statusCode: number | undefined, requestTimeoutMs: number | undefined): number | undefined {
    const base = typeof requestTimeoutMs === 'number' && Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
        ? requestTimeoutMs : undefined;
    if ((statusCode ?? 0) >= 400) return Math.min(S3_ERROR_BODY_IDLE_TIMEOUT_MS, base ?? Infinity);
    return base;
}

function responseBodyMaxBytes(request: unknown, statusCode: number | undefined): number | undefined {
    if (statusCode === undefined || statusCode < 200 || statusCode >= 300) return S3_ERROR_RESPONSE_MAX_BYTES;
    const value = request as HandlerRequest | null | undefined;
    const method = typeof value?.method === 'string' ? value.method.toUpperCase() : '';
    // Successful HEAD content-length describes the object, not a response body.
    if (method === 'HEAD') return undefined;
    if (method !== 'GET') return S3_XML_RESPONSE_MAX_BYTES;
    const query = value?.query;
    // These are the successful GET operations used here whose bodies the SDK
    // deserializes. Other successful GETs return object bytes to bounded callers.
    if (query && (Object.hasOwn(query, 'list-type') || Object.hasOwn(query, 'versioning'))) {
        return S3_XML_RESPONSE_MAX_BYTES;
    }
    return undefined;
}

function declaredContentLength(headers: Record<string, string> | undefined): number | undefined {
    if (!headers) return undefined;
    const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-length');
    const value = entry?.[1]?.trim();
    if (!value || !/^\d+$/.test(value)) return undefined;
    return Number(value);
}

function chunkByteLength(chunk: unknown, encoding: unknown): number {
    if (typeof chunk === 'string') {
        return Buffer.byteLength(chunk, typeof encoding === 'string' && Buffer.isEncoding(encoding) ? encoding : 'utf8');
    }
    if (ArrayBuffer.isView(chunk)) return chunk.byteLength;
    if (chunk instanceof ArrayBuffer) return chunk.byteLength;
    return 0;
}

function responseLimitError(maxBytes: number): Error {
    return Object.assign(new Error(`S3 response body exceeds ${maxBytes} bytes`), {
        name: 'S3ResponseLimitError', code: 'ERR_S3_RESPONSE_TOO_LARGE',
    });
}

/** Destroys a response body whose host stops sending while there is room to
 * receive. The timer runs from a read request (`_read`, or headers arriving
 * with buffer space) until the next `push`, so a slow reader applying backpressure never
 * counts as a stall. No 'data' listener is added: that would switch the body
 * into flowing mode and drop bytes before the SDK or the caller reads them.
 * Idle errors use the SDK's retryable shape (`TimeoutError`, `ETIMEDOUT`). */
function guardResponseBody(
    body: Readable,
    idleMs: number | undefined,
    maxBytes: number | undefined,
    headers: Record<string, string> | undefined,
): void {
    const stream = body as ReadableInternals;
    if (stream.destroyed) return;
    const declaredBytes = declaredContentLength(headers);
    if (maxBytes !== undefined && declaredBytes !== undefined && declaredBytes > maxBytes) {
        stream.on('error', ignoreError);
        stream.destroy(responseLimitError(maxBytes));
        return;
    }
    let receivedBytes = stream.readableLength;
    if (maxBytes !== undefined && receivedBytes > maxBytes) {
        stream.on('error', ignoreError);
        stream.destroy(responseLimitError(maxBytes));
        return;
    }
    if (stream.complete === true || stream._readableState?.ended === true) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disarm = () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
    };
    const arm = () => {
        if (idleMs === undefined || timer || stream.destroyed) return;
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
        const chunk = args[0];
        if (chunk !== null && chunk !== undefined && maxBytes !== undefined) {
            receivedBytes += chunkByteLength(chunk, args[1]);
            if (receivedBytes > maxBytes) {
                stream.on('error', ignoreError);
                stream.destroy(responseLimitError(maxBytes));
                return false;
            }
        }
        return push.apply(this, args);
    };
    stream.once('end', disarm);
    stream.once('close', disarm);
    // Headers arrived; the body has not. Wait for it unless the buffer is full.
    if (stream.readableLength < stream.readableHighWaterMark) arm();
}

/** Bounds raw XML and error bytes before deserialization inside `send()`.
 * Successful object bodies remain streaming and are bounded by their callers.
 * Wraps the SDK-created handler instance, so no Smithy package is imported. */
function guardResponseBodies(client: S3Client, defaultRequestTimeoutMs: number): void {
    // Optional chaining tolerates test doubles without a resolved config.
    const handler = (client as { config?: { requestHandler?: unknown } }).config?.requestHandler as { handle?: Handle } | undefined;
    const handle = handler?.handle;
    if (!handler || typeof handle !== 'function') return;
    handler.handle = async (request, handlerOptions) => {
        const result = await handle.call(handler, request, handlerOptions);
        const response = result?.response;
        const idleMs = bodyIdleTimeoutMs(response?.statusCode, handlerOptions?.requestTimeout ?? defaultRequestTimeoutMs);
        const maxBytes = responseBodyMaxBytes(request, response?.statusCode);
        if (response?.body instanceof Readable) guardResponseBody(response.body, idleMs, maxBytes, response.headers);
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
    guardOperationDeadline(client, options.operationTimeoutMs);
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
        options.connectionTimeoutMs, options.requestTimeoutMs, options.operationTimeoutMs, options.maxAttempts,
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
