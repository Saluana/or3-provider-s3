import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import { expect, it, vi } from 'vitest';
import { S3GenerationStore } from '../s3-generations';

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
