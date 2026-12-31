# or3-provider-s3

S3-compatible storage provider for [OR3 Chat](https://github.com/or3-chat/or3-chat) — blob uploads and downloads through server-signed presigned URLs.

Requires **Node.js 24.22.1 or newer on the 24.x line**, matching OR3 Chat. Development and CI pin **24.24.0** in `.node-version`.

## 0.0.24 release notes

**Allow `If-None-Match` in the bucket's CORS rule before upgrading**, or restoring a backup with legacy MD5 files fails. Those uploads can now create an object but never replace one.

Requests other than streamed transfers have 30 seconds in total across retries, and responses parsed in memory are capped at 8 MiB (error bodies at 1 MiB). Streamed downloads are not capped.

## What It Provides

- Registers a server-side `StorageGatewayAdapter` with ID `s3`.
- Generates short-lived presigned `PUT` and `GET` URLs for direct browser-to-S3 transfer.
- Keeps S3 credentials **server-only** — they never reach the browser.
- Binds new uploads to SHA-256 and exact content length; preserves verified legacy MD5 originals during backup restore.
- Verifies uploads on commit (size, MIME type, checksum, intent expiry) before accepting them.
- Targets AWS S3 and S3-compatible hosts that implement the required checksum and conditional-write operations.

**This is a storage-only provider.** It does not provide auth or sync. Pair it with an auth provider and a sync provider for a complete stack.

## Install

```bash
bun add or3-provider-s3
```

Local sibling package (development):

```bash
bun add or3-provider-s3@link:../or3-provider-s3
```

## Enable the Module

Add `or3-provider-s3/nuxt` to the generated provider modules list (host app):

```ts
// or3.providers.generated.ts
export const or3ProviderModules: readonly string[] = [
    "or3-provider-s3/nuxt",
    // ... other providers
];
```

Or add it directly in `nuxt.config.ts`:

```ts
export default defineNuxtConfig({
    modules: [
        'or3-provider-s3/nuxt',
        // ... other providers
    ],
});
```

The adapter only registers when the host app has auth and storage enabled and the storage provider is set to `s3`. The host gates are `auth.enabled`, `storage.enabled`, and `storage.provider` (set via `SSR_AUTH_ENABLED`, `OR3_STORAGE_ENABLED`, and `NUXT_PUBLIC_STORAGE_PROVIDER=s3`). If the provider is selected but its config is invalid, startup fails with a descriptive error.

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `OR3_STORAGE_S3_REGION` | **Yes** | — | AWS region for the bucket |
| `OR3_STORAGE_S3_BUCKET` | **Yes** | — | S3 bucket name |
| `OR3_STORAGE_S3_ACCESS_KEY_ID` | **Yes** | — | Access key ID (server-only) |
| `OR3_STORAGE_S3_SECRET_ACCESS_KEY` | **Yes** | — | Secret access key (server-only) |
| `OR3_STORAGE_S3_ENDPOINT` | No | AWS default | Custom HTTP(S) endpoint URL (R2, MinIO, B2), without credentials, query, or fragment. Must be HTTPS unless `OR3_STORAGE_S3_ALLOW_INSECURE_HTTP=true` |
| `OR3_STORAGE_S3_SESSION_TOKEN` | No | — | Session token for temporary credentials |
| `OR3_STORAGE_S3_FORCE_PATH_STYLE` | No | `false` | Use path-style URLs instead of virtual-hosted. Required by MinIO and many S3-compatible hosts |
| `OR3_STORAGE_S3_KEY_PREFIX` | No | `''` | Key prefix inside the bucket. Leading/trailing slashes are trimmed and a trailing slash is added. At most 512 bytes; control characters (including a trailing CR/LF), `\`, `?`, `#`, empty segments (`a//b`), and `.`/`..` segments are rejected at startup |
| `OR3_STORAGE_S3_URL_TTL_SECONDS` | No | `900` | Presigned URL lifetime in seconds. Integer from 1 to 3600 |
| `OR3_STORAGE_S3_REQUIRE_CHECKSUM` | No | `true` | Checksum enforcement is mandatory. Setting it to `false` is rejected at startup |
| `OR3_STORAGE_S3_ALLOW_INSECURE_HTTP` | No | `false` | Set `true` to allow an `http://` endpoint (development only) |
| `OR3_STRICT_CONFIG` | No | `false` (`true` when `NODE_ENV=production`) | Force strict config validation at startup |

Notes:

- A missing required `OR3_STORAGE_S3_*` variable is a startup error when the `s3` provider is selected (for example `Missing OR3_STORAGE_S3_BUCKET.`).
- `OR3_STORAGE_S3_ENDPOINT` must be an HTTP(S) URL without embedded credentials, query parameters, or a fragment. Unsupported schemes and credential-bearing endpoints fail startup. An empty value is allowed (uses the AWS default endpoint).
- `OR3_STORAGE_S3_URL_TTL_SECONDS` values outside 1–3600 are rejected at startup.
- `OR3_S3_INTEGRATION_TESTS=true` enables the optional MinIO round-trip test suite only. It is not a runtime setting.

## How It Works

### Server-side transport

- **One pooled client per configuration.** The registered adapter and admin
  actions share a keep-alive `S3Client` keyed by a one-way SHA-256 fingerprint
  of the endpoint, region, path style, access key ID, hashed secret and session
  token, timeouts and attempt count. Raw secrets are never used as keys or
  logged. The pool holds at most eight configurations (for example after
  credential rotation); an evicted client is destroyed after a two-minute grace
  period so in-flight requests can finish. Nitro's `close` hook releases the pool.
- **Explicit agents.** HTTP and HTTPS keep-alive agents (up to 256 sockets, 64
  idle) are created with the client. Without an explicit HTTP agent the SDK
  creates one agent per concurrent request on a cold client, so a burst opens a
  new socket set per request instead of reusing one.
- **Timeouts and retries.** Each attempt has a 2-second connection timeout and a
  5-second timeout to response headers that throws on expiry. The SDK uses
  standard retry mode with at most three attempts per operation. Calls that
  move object bytes allow 15 seconds to the first byte: legacy MD5
  verification, generation payload verification, chat attachment reads (still
  capped at 30 seconds overall) and template media reads. Template uploads
  allow 15–60 seconds, scaled by size. Commit-marker writes and reads and each
  usage-listing page are also capped at 20 seconds across all attempts, which
  bounds them even on an injected client without timeouts. Every other operation
  has 30 seconds in total, including SDK retry delays. A template upload that
  allows longer has its own allowance as the total.
- **Response limits.** Responses the SDK parses in memory are capped at 8 MiB,
  and error bodies at 1 MiB. Larger ones fail with `S3ResponseLimitError` and
  close the socket. Streamed object downloads are not affected by these caps.
- **Body watchdogs.** The SDK stops timing a request when headers arrive, so a
  host that stalls mid-body would otherwise hang the read. The SDK also parses
  XML bodies (error responses, listings) inside `send()`, out of reach of a
  caller's watchdog. The hardened client therefore bounds every response body
  at the transport: while there is room to receive, each gap between chunks
  may last at most the attempt's header timeout, and at most 5 seconds for an
  error (status 400 or above). A stalled body fails the attempt with a
  retryable `TimeoutError` and its socket is closed; a slow reader applying
  backpressure is not a stall. Every server-side body read also has a per-chunk
  idle watchdog (5 seconds for commit markers, 15 seconds for object bytes) and
  a size cap (16 KiB markers, 25 MiB template media, the declared size for
  legacy verification). A stalled or oversized body is abandoned and its socket
  closed.
- **Retry-safe commit.** A stalled HEAD or commit-marker write is retried
  individually, without re-uploading the file. A marker write that succeeded but
  lost its response is verified through the conditional-write replay path.
  Marker writes carry `Content-Length` and `x-amz-checksum-sha256`.
- **Download presigning.** The commit-marker and object HEADs run in parallel;
  the marker result takes precedence, so a missing marker is always 404.

These settings do not change direct browser upload/download timeouts or
eliminate latency at the storage host.

Code that constructs `S3StorageGatewayAdapter` directly without a `client` gets
its own hardened client and may call `adapter.destroy()` to release it. An
injected client is never destroyed by the adapter. `createHardenedS3Client()`,
`getPooledS3Client()` and `destroyPooledS3Clients()` are exported from
`dist/runtime/server/storage/s3-client.js`, which imports only the AWS SDK and
Node built-ins.

### Request flow

The provider implements the storage gateway contract. The host app's presign, commit, and delete routes call into it; file bytes always move directly between the browser and S3.

```
Client
  │
  ├─ POST /api/storage/presign-upload   ──► presignUpload()
  │                                        returns signed PUT URL + required
  │                                        headers (Content-Length,
  │                                        x-amz-checksum-sha256), intent_id
  │
  ├─ PUT  https://bucket/.../<key>      ──► direct to S3 using the signed URL
  │
  ├─ POST /api/storage/commit           ──► commit(): HEAD the object, verify
  │                                        size, MIME, checksum, intent expiry,
  │                                        consume the reserved intent, then
  │                                        write <key>.meta.json marker
  │
  ├─ POST /api/storage/presign-download ──► host endpoint verifies live canonical
  │                                        metadata; presignDownload() verifies the
  │                                        blob + commit marker, then signs GET
  │
  └─ GET  https://bucket/.../<key>      ──► direct from S3 using the signed URL
```

Deletes are server-side: `deleteObject` derives the key from the workspace and hash, rejects a mismatched `storage_id`, and fails with 503 while the object or marker exists because deletion requires provider-owned coordination. An already absent pair succeeds.

### Object Layout

```
<keyPrefix><workspaceId>/sha256:<64 hex>            ← content-addressed blob
<keyPrefix><workspaceId>/sha256:<64 hex>.meta.json  ← commit marker
```

Keys are derived, not client-chosen. The object key is always `<prefix><workspace>/<hash>`, so a client cannot target arbitrary paths.

## Security

- **Server-only credentials.** The `S3Client` is built with your access key and secret inside the Nitro server. The browser only ever receives signed URLs.
- **Short-lived URLs.** Signed URLs default to 15 minutes. The hard cap is one hour, even if a caller asks for longer.
- **Operation scope.** A signed `PUT` URL can only upload; a signed `GET` URL can only download. The host endpoint requires live canonical workspace metadata, and the adapter additionally requires both the blob and commit marker before signing.
- **Key validation.** Workspace IDs must match `[a-zA-Z0-9_-]+` and be at most 256 characters. SHA-256 hashes may use uppercase or lowercase hex, with or without the `sha256:` prefix; they are normalized to lowercase `sha256:<64 hex>` in object keys, upload metadata, checksums, and reservations. This matches the host's canonical download lookup. A caller-supplied `storage_id` that does not match the derived key is rejected with 400 on download, commit, and delete.
- **Upload binding.** Presigned uploads require the declared `Content-Length` and an `x-amz-checksum-sha256` header. Legacy originals use `Content-MD5` plus a signed `If-None-Match: *`, so their URL can create an object but never replace one. Commit verifies the stored object's size, MIME type, checksum, and workspace/hash/intent metadata. A paired sync provider enforces the original reservation expiry for both active and consumed intents. After expiry, obtain a fresh presign and upload again before committing its new intent. Without paired intent support, commit enforces the signed metadata expiry (410 when expired). A mismatch fails the commit without deleting the stored blob; a malformed request must not erase a previously committed object.
- **Safe downloads.** The host supplies canonical response overrides. Generic or active content is signed as an `application/octet-stream` attachment; supported raster images and PDFs may remain inline. S3 direct responses cannot add `X-Content-Type-Options`, so the attachment/octet-stream policy is applied in the signed request.
- **Empty files.** Zero-byte uploads are accepted when the signed size and checksum match.
- **Retry-safe commit.** The commit marker is written with `IfNoneMatch: *`. Concurrent commits, retries within the original intent lifetime after a transient sync/marker failure, and a newly verified upload of the same content succeed when the existing marker matches the workspace, canonical hash, storage ID, size, and normalized MIME. A conflicting marker returns 409. If the conditional write conflicts (409/412) but no marker is readable yet, commit returns a retryable 503 `S3 commit marker temporarily unavailable`. Failed intent consumption cannot create a marker.
- **Concurrent identical uploads.** When two intents upload the same SHA-256 bytes, the later PUT's metadata names only one intent. The other intent's commit succeeds only with paired intent support, a matching object-store SHA-256 checksum, size and MIME, and an existing marker that already matches; its own reservation is still consumed, so quota and expiry are enforced. Without a matching marker it fails with 400 as before. Legacy MD5 objects are never adopted this way.
- **Legacy verification errors.** MD5 verification requires the HEAD's ETag and pins the GET to it. A missing ETag or an S3/stream failure returns 502 `S3 legacy verification failed`; an object replaced between HEAD and GET returns a retryable 503 `Uploaded object changed during verification`; a missing object returns 404. Raw SDK errors are not returned.
- **Upload MIME.** Presign rejects an empty, non-printable-ASCII, or over-255-character MIME type with 400 before reserving quota.
- **Download filenames.** Filenames are truncated to 180 code points without splitting surrogate pairs, and unpaired surrogates are removed, so encoding the disposition cannot fail.
- **Diagnostics.** Upstream failures and integrity anomalies log one structured line, `[or3-provider-s3] <event> {...}`, with the operation, workspace ID, a short hash prefix, and the SDK error name, code, HTTP status and request ID. Credentials, error messages, object URLs and presigned URLs are never logged. `committed_marker_without_blob` means a commit marker exists without its object and should be investigated from backups.
- **Intent model.** Uploads are tied to a server-issued `intent_id`. Sync providers must implement both reservation and consumption or neither; partial support fails upload and commit with 503 before signing or accessing S3. Optional workspace quotas require the complete pair. Without either capability, uploads remain available only without a hard workspace quota. Providers that consume reservations must retain an exact consumed receipt and accept an identical retry until its original expiry without consuming it again; expired or changed intent tuples must fail.
- **Size cap.** Uploads larger than 1 GiB are rejected with 413 before any URL is signed.
- **HTTPS by default.** Plain-HTTP endpoints fail startup unless `OR3_STORAGE_S3_ALLOW_INSECURE_HTTP=true` is set explicitly (local development only).

## Bucket CORS (required)

Uploads and downloads are direct browser-to-S3 requests, so the bucket must allow CORS from your OR3 origin:

- Methods: `GET`, `PUT`, `HEAD`
- Allowed headers: `Content-Type`, `Content-MD5`, `If-None-Match`, `x-amz-*`
- Expose headers: `ETag`, `Content-Length`
- Allowed origins: your OR3 site origin(s)

The exact CORS JSON varies by host; AWS, R2, MinIO, and B2 all support equivalent rules.

## Checksum Behavior

New SHA-256 uploads require the `x-amz-checksum-sha256` header and a signed `Content-Length`. The checksum stays in the signed headers rather than being hoisted into the query, including for empty files. Both are returned with the presigned upload response. Commit requests `ChecksumMode: ENABLED` on HEAD and verifies the returned SHA-256 checksum against the declared hash. AWS requires this mode to retrieve checksums ([HeadObject API](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html)); SSE-KMS buckets also require the relevant KMS permissions. A startup warning reminds you to confirm your S3 host supports both headers; disabling enforcement (`OR3_STORAGE_S3_REQUIRE_CHECKSUM=false`) is rejected.

Legacy `md5:<32 hex>` identities (and bare/uppercase forms) are accepted for
existing files and backups. They retain their identity and references; new OR3
files still use SHA-256. Legacy PUTs require signed `Content-MD5`, content
length and `If-None-Match: *`. MD5 is not collision resistant, so an existing
object is never overwritten: a replayed or second PUT returns 412. The bucket
CORS rule must allow `If-None-Match`, or restoring a backup with legacy files
fails. If an upload finished but was never committed, restore the backup again;
each restore uses a new workspace. Commit streams and hashes the stored bytes before consuming the intent;
it does not treat ETag or user metadata as a checksum. Download presigning stays
metadata-only; legacy downloads are verified by the receiving client.
The host's workspace upload policy applies to both algorithms, up to 1 GiB.

## Storage usage

The admin **Storage usage** action (`storage.usage`) reports active metadata,
retained Trash bytes, outstanding reservations, and current S3 object bytes.
Listing is restricted to the selected workspace prefix, bounded to 10,000
objects (or a smaller `limit`), and reports unavailable/partial totals explicitly.
Objects with ambiguous or foreign metadata remain unclassified. This is a
non-atomic observation, never permission to delete objects or release quota.
The three canonical totals are queried concurrently, and the object scan lists
up to 1,000 keys per request.

The storage credential needs `ListBucket` on the configured workspace prefixes
for object totals. Without it, canonical totals remain available and the object
scan is marked unavailable. Object-store billing, previous object versions,
incomplete multipart uploads, and physical disk capacity are not measured.

## Garbage Collection Safety

Like filesystem storage, S3 cannot atomically coordinate physical object deletion
with metadata restores and reference writes in a separate sync database. Canonical
reference queries alone do not prevent this race. Destructive deletion and GC stay
disabled until the provider owns a deletion barrier honored by those writes.

GC validates its request and returns without listing or deleting objects:

```json
{ "deleted_count": 0, "status": "disabled", "reason": "deletion_coordination_required" }
```

The admin storage card exposes non-secret configuration diagnostics and a
**Check Storage GC Status** and **Storage usage** actions. It reports the same disabled reason, including
when canonical reference queries are available. Files and Trash use the selected
sync provider's canonical metadata; selecting S3 changes where bytes live.

## Backup

The bucket holds committed file bytes and their `.meta.json` markers, but a bucket alone is not a complete application backup. Recovery also needs the corresponding database snapshot and application configuration, plus the vault backup and vault key when a vault is used. A database-only backup does not include S3 objects. The current managed S3 backup and restore path is not yet qualified; do not treat a successful database backup or bucket listing as proof that the application can be recovered.

Protect bucket contents independently with:

- versioning or bucket-level backup/export on the S3 host, and
- lifecycle rules only if you first confirm they cannot remove objects GC still needs.

Do not delete `.meta.json` markers independently of their blobs.
The content-addressed key (`sha256:<hash>`) supports integrity checks, but successful recovery must be demonstrated against the actual backup and target storage. Bucket versioning or export is useful only when its retention, permissions and restore procedure have been verified.

## Development

```bash
bun run test        # Unit tests (vitest)
bun run type-check  # TypeScript check
bun run build       # Build the nuxt module
```

Additional scripts: `bun run lint` and `bun run type-check:standalone`.
CI runs the live suite against disposable MinIO on every PR and main/tag qualification
and uploads a JSON test report. The suite verifies image/PDF/generic and zero-byte
round trips, pending-download denial, safe response headers, failed-commit blob
preservation, canonical downloads after uppercase/bare SHA-256 uploads, and
disabled destructive deletion/GC. It also verifies commit retries across transient
sync and marker-write failures, concurrent commits, repeated uploads, and conflicting
marker rejection, expired-active/consumed denial, and fresh-upload recovery after expiry.
Sync-provider tests own durable receipt matching; the S3 suite uses a paired in-memory
reservation fixture and injects transient sync failure at that boundary while using
real MinIO objects and markers.

The CI fixture builds official [MinIO RELEASE.2025-10-15T17-29-55Z](https://github.com/minio/minio/releases/tag/RELEASE.2025-10-15T17-29-55Z)
from commit `9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a` using the digest-pinned
[Docker Official Go image](https://hub.docker.com/_/golang) in
`.github/fixtures/minio.Dockerfile`. MinIO now distributes its community edition
as source only, and the former `minio/minio` image is no longer publicly pullable.
The build keeps the Go toolchain fixed and verifies module downloads through Go's
checksum database. To build the same disposable fixture locally:

```bash
docker build --file .github/fixtures/minio.Dockerfile --tag or3-s3-ci-fixture .github/fixtures
```

To repeat it against your chosen host, configure `OR3_STORAGE_S3_*` for an existing
**disposable test bucket** (including endpoint, path style, and optional key prefix), then run:

```bash
OR3_S3_INTEGRATION_TESTS=true bun run test src/runtime/server/storage/__tests__/minio.integration.test.ts --reporter=dot --reporter=json --outputFile=/tmp/or3-s3-integration.json
```

The live suite also covers legacy MD5 originals, verified download proofs, and rejection of corrupted legacy bytes. Each case uses a unique workspace key and removes its own blobs/markers in `finally`.

The same opt-in run includes host qualification cases that any MinIO or Hippius
run must pass before the host is used:

- **P0-Q1:** a signed PUT with a corrupted body (correct length) is rejected with
  400 and never creates the object.
- **P0-Q2:** an overwrite PUT interrupted half-way leaves the committed object's
  ETag, length, metadata and bytes intact.
- Two intents uploading identical bytes converge only after one commits.
- Missing keys are reported as 404 (`NotFound`/`NoSuchKey`) by HEAD, GET and the adapter.
The report is a repeatable verification artifact. Host browser qualification is
`bun run test:e2e:file-backup:s3` in OR3 Chat with the disposable S3 environment
set. It uses Basic Auth + SQLite, exercises browser CORS, interrupted uploads,
cache retention, mixed MD5/SHA-256 backup/restore, Trash, and restart. The harness
owns a random object prefix and a temporary exact-origin CORS rule, then removes
both. The test credential needs CORS configuration and object cleanup permissions.
`bun run test:e2e:workspace-cloud --s3` runs the workspace isolation journey.

## Troubleshooting

| Problem | Cause | Fix |
|---|---|---|
| Startup: `Missing OR3_STORAGE_S3_REGION.` / `BUCKET` / `ACCESS_KEY_ID` / `SECRET_ACCESS_KEY` | A required env var is not set | Set the missing variable and restart |
| Startup: `OR3_STORAGE_S3_ENDPOINT must use HTTPS unless OR3_STORAGE_S3_ALLOW_INSECURE_HTTP=true` | Plain-HTTP endpoint for local dev | Set `OR3_STORAGE_S3_ALLOW_INSECURE_HTTP=true` for local MinIO only |
| Startup: `OR3_STORAGE_S3_URL_TTL_SECONDS must be between 1 and 3600` | TTL outside the allowed range or not an integer | Set the TTL to an integer from 1 to 3600 |
| Browser PUT fails with a CORS error | Bucket CORS does not allow the origin/headers | Add `GET`, `PUT`, `HEAD`, `Content-Type`, `Content-MD5`, `If-None-Match`, and `x-amz-*` headers, and expose `ETag` and `Content-Length` (see Bucket CORS) |
| Commit: `Uploaded file not found` (404) | Nothing was uploaded, often because the browser PUT was blocked | Check bucket CORS and that the client sent the returned headers |
| Commit: `Uploaded object checksum mismatch` / `size mismatch` / `content-type mismatch` (400) | Bytes, size, or MIME changed between presign and PUT | Re-upload using the exact size and type from presign; the stored object is preserved |
| Commit: `Upload intent expired` (410) | Commit happened after the upload URL expired | Presign again and upload before the TTL passes |
| Commit: `Committed object metadata does not match upload` (409) | An existing commit marker does not match the verified object | Check bucket contents and the configured key prefix; matching retries succeed automatically |
| Upload: 413 `Upload exceeds ... byte limit` | File larger than 1 GiB | Use a workspace upload policy up to 1 GiB |
| Upload or commit fails with 503 for intent support | Workspace quota needs paired reservation/consumption support, or the sync provider exposes only one half | Configure a provider implementing both `reserveUploadIntent` and `consumeUploadIntent`; neither is allowed only without a hard quota |
| Download fails with a signature error | Clock skew or a URL used after expiry | Check server/client clocks; presign a fresh URL |
| `S3 HEAD failed` / `S3 commit marker write failed` (502) | Endpoint, region, bucket, or credentials mismatch, or the key lacks `GetObject`/`PutObject`/`HeadObject`/`DeleteObject` permissions | Verify endpoint/region/bucket and the access key's bucket policy |
| Commit: `S3 commit marker temporarily unavailable` / `Uploaded object changed during verification` (503) | A concurrent marker write is not readable yet, or a legacy object was replaced during verification | Retry the commit; the upload does not need to be repeated |
| Commit: `S3 legacy verification failed` / `S3 commit marker verification failed` (502) | The host stalled or failed while returning bytes, or omitted the ETag | Check the structured `[or3-provider-s3]` warning (error name, status, request ID) and host health |
| Upload: `Invalid mime_type` (400) | The declared MIME type is empty, too long, or contains non-printable characters | Send a plain `type/subtype` value |
| Startup: `OR3_STORAGE_S3_KEY_PREFIX must be at most 512 bytes ...` | The prefix contains `.`/`..` or empty (`a//b`) segments, `\`, `?`, `#`, or control characters (a trailing newline from a secret file counts) | Use a plain slash-separated prefix without trailing CR/LF |
| Log: `committed_marker_without_blob` | A commit marker exists but its object is missing | Treat as data loss for that object; check bucket lifecycle rules and restore from backup |
| Uploads work but download URLs 404 | `OR3_STORAGE_S3_KEY_PREFIX` changed between upload and download | Keep the prefix stable; keys are derived from it |

## Compatibility

This package handles storage and uses the host auth/sync gateways. The live integration suite verifies MinIO. Other hosts must support presigned PUT with `x-amz-checksum-sha256` and signed `Content-Length`, checksum retrieval on HEAD, and conditional marker writes (`If-None-Match: *`). Run the opt-in suite against a disposable bucket on your chosen host before deployment; an S3-compatible endpoint alone does not establish compatibility.

See the host documentation for the full cloud setup: `public/_documentation/cloud/provider-s3.md` in the OR3 Chat repo.


### Testing local changes in OR3 Chat

With this repository beside `or3-chat`, run `bun install` here once, then
`bun run dev:ssr` from Chat. Chat's dev wrapper rebuilds the local provider and
prints its selected path; restart it after provider edits. Missing repositories
or failed builds fall back to installed packages with a warning.
`OR3_LOCAL_PROVIDERS=false` disables local selection. Production builds use the
installed package, so local development does not publish these changes.

Manual runs of **Publish npm package** qualify the selected revision. To
publish the qualified tarball, push a `v<version>` tag matching `package.json`.

## Retained quota and browser cache proofs

With the updated SQLite or Convex sync backend, this adapter delegates
`atomicUploadQuota: 'retained-v1'`. The backend reserves against indexed retained
usage plus active uploads atomically; Trash, logical deletion and intent expiry
do not release committed charges. Same-hash restores are deduplicated. Configure
`OR3_STORAGE_WORKSPACE_QUOTA_BYTES` explicitly (unlimited by default). Incomplete
objects, egress and request charges are not a provider billing cap. Destructive
S3 GC remains disabled without canonical deletion coordination.

Presign-download with `verify_content: true` requests `ChecksumMode: ENABLED` on
the existing object HEAD. A matching SHA-256 and content length produce
`verifiedContent: { hash, sizeBytes }` without an additional object GET. Legacy
MD5 downloads omit the proof and are verified by the receiving client. Missing or
mismatched checksums omit the proof, so browser eviction falls back to full-byte
verification. SSE-KMS permissions required for checksum HEAD also apply here.
Ordinary downloads continue to verify received bytes.

## Dormant immutable generation transport

`S3GenerationStore` and `createS3GenerationGateway` implement a disabled,
unregistered SHA-256 generation transport against the canonical SQLite upload
coordinator. Cleanup requires separate explicit enablement. Versioned payloads,
conditional uploads, permanent retirement tombstones and claim-bound exact-version
removal are qualified in a fresh disposable bucket. No existing bucket settings,
provider registration, migration or production deletion is activated.

When publication verification finds an allocated generation with no payload,
it reports `ERR_GENERATION_BYTES_MISSING`. The host can recover the upload
without treating transient S3 failures as missing content.

Every qualification call is bounded by a 15-second abort signal, so a client
without request timeouts cannot hang it. A failed qualification is not cached;
the next write re-probes. If the probe's create returns 412 after an SDK retry
(a lost acknowledgement), the store reads the probe back and continues only if
it holds this namespace and a version ID; the overwrite probe must still fail
with exactly 412. Contended receipt writes accept `409 ConditionalRequestConflict`
as well as 412 and re-read the winner up to three times before failing closed;
retirement does the same when a 409 winner's HEAD is visible before its GET.
Payload verification allows 15 seconds to the first byte. Receipt and payload body reads have idle watchdogs (`streamIdleTimeoutMs`,
default 10 seconds for receipts and 15 seconds for payload hashing) and keep the
4,096-byte receipt cap. Download presigning skips re-qualification, reads the
publication receipt and the current HEAD in parallel, and issues an extra
version HEAD only when the current version differs from the published one.

See [qualification and failure cases](docs/generation-qualification.md) and the
host's `public/_documentation/cloud/provider-s3.md` for activation prerequisites
and offline legacy backup preparation. The matching SQLite coordinator (0.0.27 or newer)
must report `retainedGenerationQuotaVersion: 1`.

Run `OR3_GENERATION_TEST_ENV=/private/path/env OR3_PROJECT_HOST_ROOT=/path/to/or3-chat bun run test:e2e:generations`.
The named lane creates and removes its own bucket and writes a JSON report under
`output/`. Optional `OR3_S3_ARTIFACT_ROOT` and `OR3_SQLITE_ARTIFACT_ROOT` select built
package roots. Never point destructive qualification at an existing data bucket.

### Hippius generation qualification

The explicit `test:e2e:generations` lane has passed ten real-network cases against
Hippius using installed S3 0.0.15 and a recorded local SQLite development artifact.
It creates new disposable buckets, including an unversioned refusal control;
existing configured buckets and objects are not selected for deletion. Keep
`OR3_GENERATION_TEST_ENV` private. Passing this protocol/accounting lane does not
activate runtime cleanup: exact installed backup/restore/restart qualification is
still required, and mutable legacy objects remain excluded.

## Workspace signup templates

Published workspace template images are kept in a separate private `template-media` namespace. The OR3 host checks publication status before serving an image.

## Chat attachments

On compatible OR3 Chat hosts the standard S3 adapter supports server-side
`readChatAttachment` for committed SHA-256 images and PDFs. Each read derives
the workspace key, checks its commit marker and issues a conditional GET using
the current ETag and object version when available. The host checks membership,
canonical metadata, length and digest before model dispatch. S3 still serves
the original to the host. The separate generation gateway remains disabled.
Older installed adapters without this method continue to use inline requests.

### Local dependency maintenance

Use the pinned Bun version and `bun install --frozen-lockfile`. The development
toolchain overrides `tar` to 8.1.12 for security fixes. The prepare script
applies a compatibility patch to `@mapbox/node-pre-gyp` 2.0.3 for promise-based
archive creation and stream extraction. Keep the override, patch and prepare
step together until the upstream dependency supports a patched tar release.
After changing them, verify a clean install, build, tests and a packed install
in OR3 Chat. The host manages its own transitive dependency fixes.
