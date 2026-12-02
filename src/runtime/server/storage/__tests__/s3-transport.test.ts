import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { H3Event } from 'h3';
import { describe, expect, it, vi } from 'vitest';
import { S3StorageGatewayAdapter } from '../s3-storage-gateway-adapter';

// Real SDK + HTTP boundary: mocked send() tests cannot detect unbounded requests,
// lost write acknowledgements, or SDK retries that accidentally replay a blob.
const hash = `sha256:${'a'.repeat(64)}`;
const input = {
    workspace_id: 'ws1', hash, storage_id: `ws1/${hash}`,
    size_bytes: 3, mime_type: 'image/png', intent_id: 'intent-1',
};

describe('S3 commit transport recovery', () => {
    it.each(['stalled HEAD', 'lost marker acknowledgement', 'persistent stall', 'access denied'])(
        '%s stays bounded and only retries the affected S3 operation', async (scenario) => {
            const requests: string[] = [];
            let marker = '';
            const consumeUploadIntent = vi.fn(async () => undefined);
            const server = createServer(async (req, res) => {
                const operation = `${req.method} ${req.url?.split('?')[0]}`;
                requests.push(operation);
                const attempt = requests.filter((entry) => entry === operation).length;
                if (scenario === 'persistent stall') return;
                if (scenario === 'access denied') {
                    res.writeHead(403).end();
                    return;
                }
                if (req.method === 'HEAD') {
                    if (scenario === 'stalled HEAD' && attempt === 1) return;
                    res.writeHead(200, {
                        'content-length': '3', 'content-type': 'image/png',
                        'x-amz-checksum-sha256': Buffer.from('a'.repeat(64), 'hex').toString('base64'),
                        'x-amz-meta-or3-workspace': 'ws1', 'x-amz-meta-or3-hash': hash,
                        'x-amz-meta-or3-intent': 'intent-1',
                        'x-amz-meta-or3-intent-expires': String(Date.now() + 60_000),
                    }).end();
                } else if (req.method === 'PUT') {
                    const chunks: Buffer[] = [];
                    for await (const chunk of req) chunks.push(Buffer.from(chunk));
                    if (marker) {
                        res.writeHead(412).end();
                    } else {
                        marker = Buffer.concat(chunks).toString();
                        if (scenario !== 'lost marker acknowledgement') res.writeHead(200).end();
                    }
                } else if (req.method === 'GET') {
                    res.writeHead(200, { 'content-type': 'application/json' }).end(marker);
                } else {
                    res.writeHead(400).end();
                }
            });
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            const adapter = new S3StorageGatewayAdapter({
                endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
                region: 'us-east-1', bucket: 'bucket', accessKeyId: 'test', secretAccessKey: 'test',
                forcePathStyle: true, keyPrefix: '', urlTtlSeconds: 900, requireChecksum: true,
            }, { getSyncGateway: () => ({ reserveUploadIntent: vi.fn(), consumeUploadIntent }) });
            let deadline: ReturnType<typeof setTimeout> | undefined;
            try {
                const commit = Promise.race([
                    adapter.commit({} as H3Event, { ...input, kind: 'image', storage_provider_id: 's3', name: 'test.png' }),
                    new Promise<never>((_, reject) => {
                        deadline = setTimeout(() => reject(new Error('Commit exceeded recovery deadline')),
                            scenario === 'persistent stall' ? 22_000 : 9_000);
                    }),
                ]);
                if (scenario === 'persistent stall' || scenario === 'access denied') {
                    await expect(commit).rejects.toMatchObject({ statusCode: 502 });
                    expect(consumeUploadIntent).not.toHaveBeenCalled();
                    expect(requests).toHaveLength(scenario === 'persistent stall' ? 3 : 1);
                    expect(marker).toBe('');
                } else {
                    await expect(commit).resolves.toBeUndefined();
                    expect(consumeUploadIntent).toHaveBeenCalledTimes(1);
                    expect(JSON.parse(marker)).toMatchObject(input);
                    const methods = requests.map((entry) => entry.split(' ')[0]);
                    expect(methods).toEqual(scenario === 'stalled HEAD'
                        ? ['HEAD', 'HEAD', 'PUT'] : ['HEAD', 'PUT', 'PUT', 'GET']);
                    expect(requests.filter((entry) => entry.startsWith('PUT ')))
                        .toEqual(expect.arrayContaining([expect.stringMatching(/\.meta\.json$/)]));
                    expect(requests.some((entry) => entry.startsWith('PUT ') && !entry.endsWith('.meta.json'))).toBe(false);
                }
            } finally {
                clearTimeout(deadline);
                server.closeAllConnections();
                await new Promise<void>((resolve) => server.close(() => resolve()));
            }
        }, 25_000,
    );
});
