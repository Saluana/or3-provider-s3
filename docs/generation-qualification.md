# Dormant immutable-generation qualification

Implementation is approved; production migration and cleanup activation are not.
No existing adapter registration, bucket setting, client wire field or live data
is changed by this work. New factories must be explicitly constructed in tests.

Failure cases to establish before implementation:

- Disabled factories perform no storage/network/database work.
- Unsupported conditional creates or disabled bucket versioning fail closed.
- A generation binds workspace, SHA-256, byte count, MIME, namespace and canonical
  allocation; legacy MD5/hash-only paths are never adopted implicitly.
- Concurrent uploads have one conditional-create winner. Commit freezes the
  verified immutable VersionId; downloads never resolve a mutable latest alias.
- Canonical publication, metadata/reference writes, restoration and deletion
  claims use the existing SQLite coordinator and its transaction guards.
- Missing/mismatched/transaction-local claims cannot authorize byte removal.
- Cleanup retains a permanent non-delete-marker tombstone at the upload key
  before removing an exact old VersionId. Old signed uploads cannot recreate it.
- Two workers, lost delete responses and retries cannot remove another generation
  or release accounting before exact-version absence is verified.
- Restore-before-claim retains bytes; claim-before-restore rejects stale writes.
- Failed or incomplete proof retains the allocation/accounting hold.
- Legacy identity migration is prepared from verified backup originals; execution
  remains unavailable until backed-up cutover is separately approved.

Hippius's published compatibility matrix is stale on conditional creates. A real
disposable-bucket probe on 2026-11-05 verified If-None-Match overwrite rejection,
concurrent-create exclusion, immutable version reads and exact-version removal
while a retained tombstone still rejects stale uploads. This evidence does not
authorize turning on cleanup or changing an existing bucket's versioning.

Transport resilience (provider-only, no activation change):

- Qualification probes are bounded by 15-second abort signals and are re-run
  after a failure instead of caching the rejection. A 412 on the probe's own
  fresh key is accepted only after reading back this namespace's probe and its
  version ID; the overwrite probe must still fail with exactly 412.
- Allocation, publication and retirement treat `409 ConditionalRequestConflict`
  as contention and re-read the winner (three reads at most), including a
  retirement whose HEAD is visible before its GET; a mismatched or missing
  receipt still fails closed.
- Receipt and payload reads have per-chunk idle watchdogs while keeping full
  SHA-256 hashing, exact sizes and the 4,096-byte receipt cap. Payload
  verification allows 15 seconds to the first byte.
- Download presigning reads the publication and current HEAD in one parallel
  round trip and does not re-qualify the bucket; writers still do. Download
  filenames are sanitized (lone surrogates, control characters, separators)
  before they are percent-encoded.
