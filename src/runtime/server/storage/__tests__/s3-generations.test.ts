import { createHash, randomUUID } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import {
    DeleteObjectCommand, GetBucketVersioningCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { describe, expect, it, vi } from 'vitest';
import { S3GenerationStore, type S3GenerationSpec } from '../s3-generations';

vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: vi.fn(async () => 'https://signed.example') }));

it.each([404, 503])('classifies a generation payload HEAD failure (%i)', async status => {
    const send = vi.fn();
    const namespaceId = randomUUID();
    const store = new S3GenerationStore({
        client: { send } as unknown as S3Client, bucket: 'test', namespaceId, enabled: true,
    });
    const spec = {
        workspaceId: 'workspace', generationId: randomUUID(), hash: 'sha256:' + 'a'.repeat(64),
        sizeBytes: 1, mimeType: 'image/png',
    };
    const ready = Buffer.from(JSON.stringify({
        ...spec, namespaceId, storageId: store.storageId(spec), readyReceiptId: randomUUID(),
    }));
    const failure = { $metadata: { httpStatusCode: status } };
    send.mockResolvedValueOnce({ Status: 'Enabled' })
        .mockResolvedValueOnce({ VersionId: 'probe' })
        .mockRejectedValueOnce({ $metadata: { httpStatusCode: 412 } })
        .mockResolvedValueOnce({ Body: Readable.from([ready]), ContentLength: ready.length })
        .mockRejectedValueOnce(failure);
    const result = store.verifyPublication(spec);
    if (status === 404) await expect(result).rejects.toMatchObject({ code: 'ERR_GENERATION_BYTES_MISSING' });
    else await expect(result).rejects.toBe(failure);
});

// Failures: a transient or hung probe that poisons every later write, a lost
// probe acknowledgement read as unsupported, a 409 conditional conflict read
// as a missing receipt, stalled bodies, and extra round trips on downloads.
type Route = (command: unknown, options?: { abortSignal?: AbortSignal }) => unknown;
const status = (code: number) => Object.assign(new Error(`HTTP ${code}`), { $metadata: { httpStatusCode: code } });
const BYTES = Buffer.from('x');
const HASH = `sha256:${createHash('sha256').update(BYTES).digest('hex')}`;

function fixture(options: { streamIdleTimeoutMs?: number } = {}) {
    let route: Route = () => { throw new Error('unrouted'); };
    const send = vi.fn(async (command: unknown, sendOptions?: { abortSignal?: AbortSignal }) => {
        const value = route(command, sendOptions);
        if (value instanceof Error) throw value;
        return value;
    });
    const namespaceId = randomUUID();
    const store = new S3GenerationStore({
        client: { send } as unknown as S3Client, bucket: 'bucket', namespaceId, enabled: true, cleanupEnabled: true,
        conflictRetryDelayMs: 1, ...options,
    });
    const spec: S3GenerationSpec = { workspaceId: 'workspace', generationId: randomUUID(), hash: HASH, sizeBytes: 1, mimeType: 'image/png' };
    const storageId = store.storageId(spec);
    const ready = { ...spec, namespaceId, storageId, readyReceiptId: randomUUID() };
    const json = (value: object) => {
        const body = Buffer.from(JSON.stringify(value));
        return { Body: Readable.from([body]), ContentLength: body.length };
    };
    const payloadHead = (versionId = 'v1') => ({
        VersionId: versionId, ContentLength: 1, ContentType: 'image/png',
        Metadata: { 'or3-kind': 'payload', 'or3-namespace': namespaceId, 'or3-generation': spec.generationId, 'or3-hash': HASH, 'or3-workspace': 'workspace' },
    });
    const key = (command: unknown) => (command as { input: { Key?: string } }).input.Key ?? '';
    return {
        send, store, spec, storageId, ready, json, payloadHead, key, namespaceId,
        setRoute(next: Route) { route = next; },
    };
}

/** A qualified bucket: versioning on, fresh probe created, overwrite rejected. */
function qualified(f: ReturnType<typeof fixture>, rest: Route): Route {
    return (command, options) => {
        if (command instanceof GetBucketVersioningCommand) return { Status: 'Enabled' };
        if (f.key(command).includes('/protocol-')) {
            if (command instanceof PutObjectCommand) {
                return (command.input.Body as Buffer).toString().includes('overwritten') ? status(412) : { VersionId: 'probe' };
            }
        }
        return rest(command, options);
    };
}

describe('S3 generation qualification', () => {
    it('keeps the probe deadline through the lost-acknowledgement body read', async () => {
        const f = fixture();
        const controller = new AbortController();
        const response = f.json({ namespaceId: f.namespaceId });
        f.setRoute((command) => {
            if (command instanceof GetBucketVersioningCommand) return { Status: 'Enabled' };
            if (command instanceof PutObjectCommand) return status(412);
            if (command instanceof GetObjectCommand) {
                controller.abort(new Error('probe deadline'));
                return response;
            }
            throw new Error('unexpected');
        });
        const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
        try {
            await expect(f.store.allocate(f.spec)).rejects.toThrow('probe deadline');
            expect(response.Body.destroyed).toBe(true);
        } finally { timeout.mockRestore(); }
    });

    it('bounds every probe call and recovers after a transient failure', async () => {
        const f = fixture();
        let failProbe = true;
        f.setRoute((command, options) => {
            if (command instanceof GetBucketVersioningCommand) return { Status: 'Enabled' };
            if (f.key(command).includes('/protocol-') && command instanceof PutObjectCommand) {
                expect(options?.abortSignal).toBeInstanceOf(AbortSignal);
                if (failProbe) { failProbe = false; return status(503); }
                return (command.input.Body as Buffer).toString().includes('overwritten') ? status(412) : { VersionId: 'probe' };
            }
            if (command instanceof PutObjectCommand) return { VersionId: 'r1' };
            if (command instanceof GetObjectCommand) return f.json(f.ready);
            if (command instanceof HeadObjectCommand) return status(404);
            throw new Error('unexpected');
        });
        await expect(f.store.allocate(f.spec)).rejects.toMatchObject({ $metadata: { httpStatusCode: 503 } });
        await expect(f.store.allocate(f.spec)).resolves.toMatchObject({ readyReceiptId: f.ready.readyReceiptId });
        const versioning = f.send.mock.calls.filter(([command]) => command instanceof GetBucketVersioningCommand);
        expect(versioning.every(([, options]) => options?.abortSignal instanceof AbortSignal)).toBe(true);
        // Qualified once: a later write reuses the result.
        const probes = () => f.send.mock.calls.filter(([command]) => f.key(command).includes('/protocol-')).length;
        const before = probes();
        await f.store.allocate(f.spec);
        expect(probes()).toBe(before);
    });

    it.each([
        ['our own object after a lost acknowledgement', (ns: string) => ({ namespaceId: ns }), true],
        ['a foreign object', () => ({ namespaceId: randomUUID() }), false],
    ])('reads back a 412 on the fresh probe key and accepts only %s', async (_label, stored, accepted) => {
        const f = fixture();
        let creates = 0;
        f.setRoute((command) => {
            if (command instanceof GetBucketVersioningCommand) return { Status: 'Enabled' };
            if (f.key(command).includes('/protocol-')) {
                if (command instanceof PutObjectCommand) {
                    if ((command.input.Body as Buffer).toString().includes('overwritten')) return status(412);
                    creates++;
                    return status(412);
                }
                if (command instanceof GetObjectCommand) return f.json(stored(f.namespaceId));
                if (command instanceof HeadObjectCommand) return { VersionId: 'probe-v1' };
            }
            if (command instanceof PutObjectCommand) return { VersionId: 'r1' };
            if (command instanceof GetObjectCommand) return f.json(f.ready);
            if (command instanceof HeadObjectCommand) return status(404);
            throw new Error('unexpected');
        });
        const result = f.store.allocate(f.spec);
        if (accepted) await expect(result).resolves.toMatchObject({ storageId: f.storageId });
        else await expect(result).rejects.toThrow('S3 conditional create probe is inconsistent');
        expect(creates).toBe(1);
    });

    it.each([409, 200])('rejects an overwrite probe answered with %i', async (code) => {
        const f = fixture();
        f.setRoute((command) => {
            if (command instanceof GetBucketVersioningCommand) return { Status: 'Enabled' };
            if (command instanceof PutObjectCommand) {
                if (!(command.input.Body as Buffer).toString().includes('overwritten')) return { VersionId: 'probe' };
                return code === 200 ? { VersionId: 'overwrite' } : status(code);
            }
            throw new Error('unexpected');
        });
        await expect(f.store.allocate(f.spec)).rejects.toThrow(code === 200 ? 'S3 conditional create is unsupported' : `HTTP ${code}`);
    });
});

describe('S3 generation conditional-write contention', () => {
    it.each([
        [409, 2, true],
        [409, Infinity, false],
        [412, Infinity, false],
    ])('reads back the winner after a %i (visible after %s reads)', async (code, visibleAt, succeeds) => {
        const f = fixture();
        let reads = 0;
        f.setRoute(qualified(f, (command) => {
            if (command instanceof PutObjectCommand) return status(code);
            if (command instanceof GetObjectCommand) return ++reads >= visibleAt ? f.json(f.ready) : status(404);
            if (command instanceof HeadObjectCommand) return status(404);
            throw new Error('unexpected');
        }));
        const result = f.store.allocate(f.spec);
        if (succeeds) await expect(result).resolves.toMatchObject({ readyReceiptId: f.ready.readyReceiptId });
        else await expect(result).rejects.toThrow('Generation readiness is missing');
        // 412 means the winner is durable: one read. 409 allows a bounded wait.
        expect(reads).toBe(code === 412 ? 1 : succeeds ? 2 : 3);
    });

    it('still fails closed when the 409 winner is a different receipt', async () => {
        const f = fixture();
        f.setRoute(qualified(f, (command) => {
            if (command instanceof PutObjectCommand) return status(409);
            if (command instanceof GetObjectCommand) return f.json({ ...f.ready, sizeBytes: 2 });
            throw new Error('unexpected');
        }));
        await expect(f.store.allocate(f.spec)).rejects.toThrow('Generation receipt mismatch');
    });

    it.each(['verify', 'download', 'remove'])('rejects a publication missing its immutable version during %s', async operation => {
        const f = fixture();
        f.setRoute(qualified(f, command => {
            if (command instanceof HeadObjectCommand) return f.payloadHead();
            if (command instanceof GetObjectCommand) return f.json(f.ready);
            throw new Error('Unexpected mutation');
        }));
        const coordinator = {
            version: 1, storageProviderId: 's3',
            getGeneration: async () => ({ ...f.ready, state: 'claimed', claimId: 'claim' }),
        } as unknown as Parameters<S3GenerationStore['removeGeneration']>[2];
        const result = operation === 'verify' ? f.store.verifyPublication(f.spec)
            : operation === 'download' ? f.store.presignDownload(f.spec, 60)
            : f.store.removeGeneration(f.spec, 'claim', coordinator);
        await expect(result).rejects.toThrow('Unversioned publication');
        expect(f.send.mock.calls.some(([command]) => command instanceof DeleteObjectCommand ||
            (command instanceof PutObjectCommand && f.key(command) === f.storageId))).toBe(false);
    });

    it('reads back a publication after a 409 conflict', async () => {
        const f = fixture();
        let publicationReads = 0;
        const publication = { ...f.ready, versionId: 'v1' };
        f.setRoute(qualified(f, (command) => {
            const key = f.key(command);
            if (command instanceof PutObjectCommand && key.endsWith('.published.json')) return status(409);
            if (command instanceof HeadObjectCommand) return f.payloadHead();
            if (command instanceof GetObjectCommand) {
                if (key.endsWith('.ready.json')) return f.json(f.ready);
                // Initial lookup, then the 409 winner becomes visible on the second readback.
                if (key.endsWith('.published.json')) return publicationReads++ < 2 ? status(404) : f.json(publication);
                return { Body: Readable.from([BYTES]), VersionId: 'v1', ContentLength: 1 };
            }
            throw new Error('unexpected');
        }));
        await expect(f.store.verifyPublication(f.spec)).resolves.toMatchObject({ versionId: 'v1' });
        expect(publicationReads).toBe(3);
    });

    it('waits and retries retirement after a 409 conflict', async () => {
        const f = fixture();
        let puts = 0;
        let retired: Record<string, unknown> | undefined;
        f.setRoute(qualified(f, (command) => {
            const key = f.key(command);
            if (command instanceof GetObjectCommand && key.endsWith('.ready.json')) return f.json(f.ready);
            if (command instanceof HeadObjectCommand) {
                if ((command.input as { VersionId?: string }).VersionId) return status(404);
                return retired ? { ...f.payloadHead('r1'), Metadata: { ...f.payloadHead().Metadata, 'or3-kind': 'retired' } } : f.payloadHead();
            }
            if (command instanceof PutObjectCommand && key === f.storageId) {
                if (puts++ === 0) return status(409);
                retired = JSON.parse((command.input.Body as Buffer).toString());
                return { VersionId: 'r1' };
            }
            if (command instanceof GetObjectCommand && key === f.storageId) return f.json(retired!);
            if (command instanceof DeleteObjectCommand) return {};
            throw new Error(`unexpected ${key}`);
        }));
        const retire = (f.store as unknown as { retire(spec: S3GenerationSpec, claimId: string, expected?: string): Promise<void> }).retire;
        await expect(retire.call(f.store, f.spec, 'claim-1', 'v1')).resolves.toBeUndefined();
        expect(puts).toBe(2);
    });

    it('re-reads a retirement whose 409 winner is visible to HEAD before GET', async () => {
        const f = fixture();
        const winner = { ...f.ready, claimId: 'claim-1', removedVersionId: null };
        let heads = 0;
        let receiptReads = 0;
        f.setRoute(qualified(f, (command) => {
            const key = f.key(command);
            if (command instanceof GetObjectCommand && key.endsWith('.ready.json')) return f.json(f.ready);
            // HEAD 404 -> PUT 409 -> HEAD 200 (retired) -> GET 404 -> GET 200.
            if (command instanceof HeadObjectCommand) {
                return heads++ === 0 ? status(404) : { ...f.payloadHead('r1'), Metadata: { ...f.payloadHead().Metadata, 'or3-kind': 'retired' } };
            }
            if (command instanceof PutObjectCommand && key === f.storageId) return status(409);
            if (command instanceof GetObjectCommand && key === f.storageId) return receiptReads++ === 0 ? status(404) : f.json(winner);
            throw new Error(`unexpected ${key}`);
        }));
        const retire = (f.store as unknown as { retire(spec: S3GenerationSpec, claimId: string, expected?: string): Promise<void> }).retire;
        await expect(retire.call(f.store, f.spec, 'claim-1')).resolves.toBeUndefined();
        // Delayed receipt, its readback, then the durable fence check.
        expect(receiptReads).toBe(3);
        expect(f.send.mock.calls.filter(([command]) => command instanceof PutObjectCommand && f.key(command) === f.storageId)).toHaveLength(1);
        expect(f.send.mock.calls.some(([command]) => command instanceof DeleteObjectCommand)).toBe(false);
    });

    it('still fails closed when a retirement receipt never becomes readable', async () => {
        const f = fixture();
        let heads = 0;
        f.setRoute(qualified(f, (command) => {
            const key = f.key(command);
            if (command instanceof GetObjectCommand && key.endsWith('.ready.json')) return f.json(f.ready);
            if (command instanceof HeadObjectCommand) {
                return heads++ === 0 ? status(404) : { ...f.payloadHead('r1'), Metadata: { ...f.payloadHead().Metadata, 'or3-kind': 'retired' } };
            }
            if (command instanceof PutObjectCommand) return status(409);
            if (command instanceof GetObjectCommand) return status(404);
            throw new Error(`unexpected ${key}`);
        }));
        const retire = (f.store as unknown as { retire(spec: S3GenerationSpec, claimId: string): Promise<void> }).retire;
        await expect(retire.call(f.store, f.spec, 'claim-1')).rejects.toThrow('Retirement receipt missing');
        expect(f.send.mock.calls.filter(([command]) => command instanceof GetObjectCommand && f.key(command) === f.storageId)).toHaveLength(3);
    });

    it.each([{ name: 'NotFound' }, { name: 'NoSuchKey' }, { $metadata: { httpStatusCode: 404 } }])(
        'treats %j as absent', async (error) => {
            const f = fixture();
            f.setRoute(() => Object.assign(new Error('missing'), error));
            await expect(f.store.inspectAllocation(f.spec)).resolves.toBeNull();
        });
});

describe('S3 generation download presigning', () => {
    it.each([
        ['current version is the publication', 'v1', 2],
        ['publication is an older retained version', 'v2', 3],
    ])('uses one parallel round trip when %s', async (_label, currentVersion, calls) => {
        const f = fixture();
        const publication = { ...f.ready, versionId: 'v1' };
        const inFlight: string[] = [];
        let concurrent = 0;
        f.setRoute((command) => {
            inFlight.push(f.key(command));
            concurrent = Math.max(concurrent, inFlight.length);
            if (command instanceof GetObjectCommand) return f.json(publication);
            if (command instanceof HeadObjectCommand) {
                return (command.input as { VersionId?: string }).VersionId === 'v1' ? f.payloadHead('v1') : f.payloadHead(currentVersion);
            }
            throw new Error('unexpected');
        });
        await expect(f.store.presignDownload(f.spec, 60)).resolves.toBe('https://signed.example');
        expect(f.send).toHaveBeenCalledTimes(calls);
        expect(f.send.mock.calls.some(([command]) => command instanceof GetBucketVersioningCommand)).toBe(false);
        expect(concurrent).toBeGreaterThanOrEqual(2);
    });

    it('escapes reserved punctuation in the signed generation filename', async () => {
        const f = fixture();
        f.setRoute(command => command instanceof GetObjectCommand ? f.json({ ...f.ready, versionId: 'v1' }) : f.payloadHead());
        await f.store.presignDownload(f.spec, 60, { mimeType: 'image/png', disposition: 'inline', filename: 'photo (1).png' });
        const command = vi.mocked(getSignedUrl).mock.calls.at(-1)![1] as GetObjectCommand;
        expect(command.input.ResponseContentDisposition).toBe("inline; filename*=UTF-8''photo%20%281%29.png");
    });

    // The host's policy truncates by UTF-16 unit and can split a surrogate
    // pair; encodeURIComponent would throw URIError on the lone half.
    it.each([
        ['a pair split by truncation', 'a'.repeat(179) + '\uD83D', 'a'.repeat(179)],
        ['a lone high surrogate', 'x\uD800y.png', 'xy.png'],
        ['a lone low surrogate', '\uDC00', 'download'],
        ['an intact pair', 'photo-\uD83D\uDE00.png', 'photo-\uD83D\uDE00.png'],
    ])('signs a download filename with %s', async (_label, filename, expected) => {
        const f = fixture();
        const publication = { ...f.ready, versionId: 'v1' };
        f.setRoute((command) => command instanceof GetObjectCommand ? f.json(publication) : f.payloadHead('v1'));
        await expect(f.store.presignDownload(f.spec, 60, { mimeType: 'image/png', disposition: 'inline', filename }))
            .resolves.toBe('https://signed.example');
        const command = vi.mocked(getSignedUrl).mock.calls.at(-1)![1] as GetObjectCommand;
        expect(command.input.ResponseContentDisposition).toBe(`inline; filename*=UTF-8''${encodeURIComponent(expected)}`);
    });

    it.each([
        ['publication missing', () => status(404), () => ({}), 'Generation publication missing'],
        ['payload missing', (f: ReturnType<typeof fixture>) => f.json({ ...f.ready, versionId: 'v1' }), () => status(404), 'Generation bytes missing'],
        ['payload HEAD failure', (f: ReturnType<typeof fixture>) => f.json({ ...f.ready, versionId: 'v1' }), () => status(503), 'HTTP 503'],
        ['foreign publication', (f: ReturnType<typeof fixture>) => f.json({ ...f.ready, namespaceId: randomUUID(), versionId: 'v1' }), () => status(503), 'Generation receipt mismatch'],
    ])('fails closed when %s', async (_label, get, head, message) => {
        const f = fixture();
        f.setRoute((command) => command instanceof GetObjectCommand ? get(f) : head());
        await expect(f.store.presignDownload(f.spec, 60)).rejects.toThrow(message);
    });
});

describe('S3 generation body reads', () => {
    function stalled(first: string) {
        const stream = new PassThrough();
        stream.write(first);
        return stream;
    }

    it('abandons a stalled receipt body', async () => {
        const f = fixture({ streamIdleTimeoutMs: 30 });
        const body = stalled('{');
        f.setRoute(() => ({ Body: body, ContentLength: 100 }));
        await expect(f.store.inspectAllocation(f.spec)).rejects.toMatchObject({ code: 'ERR_S3_STREAM_IDLE_TIMEOUT' });
        expect(body.destroyed).toBe(true);
    });

    it('keeps the 4096-byte receipt cap', async () => {
        const f = fixture();
        f.setRoute(() => ({ Body: Readable.from([Buffer.alloc(4097, 32)]), ContentLength: 10 }));
        await expect(f.store.inspectAllocation(f.spec)).rejects.toThrow('Oversized generation receipt');
        f.setRoute(() => ({ Body: Readable.from(['{}']) }));
        await expect(f.store.inspectAllocation(f.spec)).rejects.toThrow('Oversized generation receipt');
    });

    it.each([
        ['stalled payload', () => ({ Body: stalled(''), VersionId: 'v1', ContentLength: 1 }), 'stalled'],
        ['oversized payload', () => ({ Body: Readable.from([Buffer.from('xx')]), VersionId: 'v1', ContentLength: 1 }), 'Generation exceeds reserved size'],
        ['corrupted payload', () => ({ Body: Readable.from([Buffer.from('y')]), VersionId: 'v1', ContentLength: 1 }), 'Generation content verification failed'],
    ])('rejects a %s during publication verification', async (_label, payload, message) => {
        const f = fixture({ streamIdleTimeoutMs: 30 });
        f.setRoute(qualified(f, (command) => {
            const key = f.key(command);
            if (command instanceof HeadObjectCommand) return f.payloadHead();
            if (command instanceof GetObjectCommand && key.endsWith('.ready.json')) return f.json(f.ready);
            if (command instanceof GetObjectCommand && key.endsWith('.published.json')) return status(404);
            if (command instanceof GetObjectCommand) return payload();
            throw new Error('unexpected');
        }));
        await expect(f.store.verifyPublication(f.spec)).rejects.toThrow(message);
        expect(f.send.mock.calls.some(([command]) => command instanceof PutObjectCommand && f.key(command).endsWith('.published.json'))).toBe(false);
    });
});
