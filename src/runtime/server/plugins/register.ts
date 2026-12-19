/**
 * Nitro server plugin — registers the S3 storage adapter.
 */
import { useRuntimeConfig } from '#imports';
import { defineNitroPlugin } from 'nitropack/runtime/plugin';
import { registerStorageGatewayAdapter } from '~~/server/storage/gateway/registry';
import { registerProviderAdminAdapter } from '~~/server/admin/providers/registry';
import { s3StorageAdminAdapter } from '../admin/adapters/storage-s3';
import { validateS3StorageConfig } from '../storage/s3-config';
import { createS3StorageGatewayAdapter } from '../storage/s3-storage-gateway-adapter';
import { destroyPooledS3Clients } from '../storage/s3-client';

export default defineNitroPlugin((nitroApp) => {
    const config = useRuntimeConfig();
    const diagnostics = validateS3StorageConfig(config);
    for (const warning of diagnostics.warnings) {
        console.warn(`[or3-provider-s3] ${warning}`);
    }

    if (!diagnostics.config.authEnabled || !diagnostics.config.storageEnabled) return;
    if (diagnostics.config.providerId !== 's3') return;

    if (!diagnostics.isValid) {
        const message = `${diagnostics.errors.join(' ')} Install/configure s3 storage provider env values and restart.`;
        throw new Error(message);
    }

    registerStorageGatewayAdapter({
        id: 's3',
        order: 100,
        create: createS3StorageGatewayAdapter,
    });
    registerProviderAdminAdapter(s3StorageAdminAdapter);
    // Release pooled keep-alive sockets on shutdown.
    nitroApp?.hooks?.hook('close', () => { destroyPooledS3Clients(); });
});
