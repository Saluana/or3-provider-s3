import { afterEach, describe, expect, it } from 'vitest';
import { resolveS3UrlTtlSeconds, validateS3StorageConfig } from '../s3-config';

function makeRuntimeConfig(overrides: Record<string, unknown> = {}): ReturnType<typeof useRuntimeConfig> {
    return {
        auth: { enabled: true, strict: false },
        storage: { enabled: true, provider: 's3' },
        public: { auth: { enabled: true }, storage: { enabled: true, provider: 's3' } },
        ...overrides,
    } as ReturnType<typeof useRuntimeConfig>;
}

describe('s3-config', () => {
    afterEach(() => {
        delete process.env.OR3_STORAGE_S3_URL_TTL_SECONDS;
        delete process.env.OR3_STORAGE_S3_ENDPOINT;
        delete process.env.OR3_STORAGE_S3_REGION;
        delete process.env.OR3_STORAGE_S3_BUCKET;
        delete process.env.OR3_STORAGE_S3_ACCESS_KEY_ID;
        delete process.env.OR3_STORAGE_S3_SECRET_ACCESS_KEY;
        delete process.env.OR3_STORAGE_S3_SESSION_TOKEN;
        delete process.env.OR3_STORAGE_S3_FORCE_PATH_STYLE;
        delete process.env.OR3_STORAGE_S3_KEY_PREFIX;
        delete process.env.OR3_STORAGE_S3_REQUIRE_CHECKSUM;
        delete process.env.OR3_STORAGE_S3_ALLOW_INSECURE_HTTP;
    });

    it('rejects invalid TTL env values', () => {
        process.env.OR3_STORAGE_S3_URL_TTL_SECONDS = 'not-a-number';
        expect(() => resolveS3UrlTtlSeconds()).toThrow(
            'OR3_STORAGE_S3_URL_TTL_SECONDS must be an integer between 1 and 3600.'
        );
    });

    it('rejects out-of-range TTL env values', () => {
        process.env.OR3_STORAGE_S3_URL_TTL_SECONDS = '0';
        expect(() => resolveS3UrlTtlSeconds()).toThrow(
            'OR3_STORAGE_S3_URL_TTL_SECONDS must be between 1 and 3600.'
        );
    });

    it('accepts valid TTL from env', () => {
        process.env.OR3_STORAGE_S3_URL_TTL_SECONDS = '120';
        expect(resolveS3UrlTtlSeconds()).toBe(120);
    });

    it('rejects URL lifetimes longer than one hour', () => {
        process.env.OR3_STORAGE_S3_URL_TTL_SECONDS = '3601';
        expect(() => resolveS3UrlTtlSeconds()).toThrow(
            'OR3_STORAGE_S3_URL_TTL_SECONDS must be between 1 and 3600.'
        );
    });

    it('validates required env vars', () => {
        const diagnostics = validateS3StorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(false);
        expect(diagnostics.errors).toContain('Missing OR3_STORAGE_S3_REGION.');
        expect(diagnostics.errors).toContain('Missing OR3_STORAGE_S3_BUCKET.');
        expect(diagnostics.errors).toContain('Missing OR3_STORAGE_S3_ACCESS_KEY_ID.');
        expect(diagnostics.errors).toContain('Missing OR3_STORAGE_S3_SECRET_ACCESS_KEY.');
    });

    it('accepts valid config values', () => {
        process.env.OR3_STORAGE_S3_REGION = 'us-east-1';
        process.env.OR3_STORAGE_S3_BUCKET = 'bucket';
        process.env.OR3_STORAGE_S3_ACCESS_KEY_ID = 'ak';
        process.env.OR3_STORAGE_S3_SECRET_ACCESS_KEY = 'sk';

        const diagnostics = validateS3StorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(true);
        expect(diagnostics.config.keyPrefix).toBe('');
        expect(diagnostics.config.requireChecksum).toBe(true);
    });

    it('rejects disabling checksum enforcement', () => {
        process.env.OR3_STORAGE_S3_REGION = 'us-east-1';
        process.env.OR3_STORAGE_S3_BUCKET = 'bucket';
        process.env.OR3_STORAGE_S3_ACCESS_KEY_ID = 'ak';
        process.env.OR3_STORAGE_S3_SECRET_ACCESS_KEY = 'sk';
        process.env.OR3_STORAGE_S3_REQUIRE_CHECKSUM = 'false';

        const diagnostics = validateS3StorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(false);
        expect(diagnostics.errors).toContain(
            'OR3_STORAGE_S3_REQUIRE_CHECKSUM=false is not supported; checksum enforcement is required.'
        );
    });

    it('normalizes key prefix with trailing slash', () => {
        process.env.OR3_STORAGE_S3_REGION = 'us-east-1';
        process.env.OR3_STORAGE_S3_BUCKET = 'bucket';
        process.env.OR3_STORAGE_S3_ACCESS_KEY_ID = 'ak';
        process.env.OR3_STORAGE_S3_SECRET_ACCESS_KEY = 'sk';
        process.env.OR3_STORAGE_S3_KEY_PREFIX = '/or3/storage/';

        const diagnostics = validateS3StorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(true);
        expect(diagnostics.config.keyPrefix).toBe('or3/storage/');
    });

    it.each([
        ['parent traversal', 'or3/../other'],
        ['leading traversal', '../or3'],
        ['current-directory segment', 'or3/./storage'],
        ['backslash', 'or3\\storage'],
        ['query delimiter', 'or3?x=1'],
        ['fragment delimiter', 'or3#frag'],
        ['control character', 'or3/\u0007bell'],
        ['embedded newline', 'or3/\nstorage'],
        ['trailing CRLF', 'prefix\r\n'],
        ['trailing newline after padding', ' or3/storage \n'],
        ['lone newline', '\n'],
        ['empty internal segment', 'a//b'],
        ['empty segment after normalization', '/or3//storage/'],
        ['overlong prefix', 'p'.repeat(512)],
    ])('rejects a key prefix with %s', (_label, prefix) => {
        process.env.OR3_STORAGE_S3_REGION = 'us-east-1';
        process.env.OR3_STORAGE_S3_BUCKET = 'bucket';
        process.env.OR3_STORAGE_S3_ACCESS_KEY_ID = 'ak';
        process.env.OR3_STORAGE_S3_SECRET_ACCESS_KEY = 'sk';
        process.env.OR3_STORAGE_S3_KEY_PREFIX = prefix;

        const diagnostics = validateS3StorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(false);
        expect(diagnostics.errors.some(error => error.startsWith('OR3_STORAGE_S3_KEY_PREFIX '))).toBe(true);
        expect(diagnostics.config.keyPrefix).toBe('');
    });

    it.each([
        ['/or3/storage/', 'or3/storage/'],
        ['tenant..name/files', 'tenant..name/files/'],
        [' or3/storage ', 'or3/storage/'],
        ['or3/storage', 'or3/storage/'],
        ['///', ''],
        ['p'.repeat(511), `${'p'.repeat(511)}/`],
    ])('accepts and normalizes key prefix %j', (prefix, expected) => {
        process.env.OR3_STORAGE_S3_REGION = 'us-east-1';
        process.env.OR3_STORAGE_S3_BUCKET = 'bucket';
        process.env.OR3_STORAGE_S3_ACCESS_KEY_ID = 'ak';
        process.env.OR3_STORAGE_S3_SECRET_ACCESS_KEY = 'sk';
        process.env.OR3_STORAGE_S3_KEY_PREFIX = prefix;

        const diagnostics = validateS3StorageConfig(makeRuntimeConfig());
        expect(diagnostics.errors).toEqual([]);
        expect(diagnostics.config.keyPrefix).toBe(expected);
    });

    it.each([
        'not-a-url',
        'ftp://storage.example',
        'file:///tmp/storage',
        'https://access:secret@storage.example',
        'https://storage.example?credential=secret',
        'https://storage.example#fragment',
    ])('rejects unsupported or credential-bearing endpoint %s', (endpoint) => {
        process.env.OR3_STORAGE_S3_REGION = 'us-east-1';
        process.env.OR3_STORAGE_S3_BUCKET = 'bucket';
        process.env.OR3_STORAGE_S3_ACCESS_KEY_ID = 'ak';
        process.env.OR3_STORAGE_S3_SECRET_ACCESS_KEY = 'sk';
        process.env.OR3_STORAGE_S3_ENDPOINT = endpoint;

        const diagnostics = validateS3StorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(false);
        expect(diagnostics.errors.some(error => error.startsWith('OR3_STORAGE_S3_ENDPOINT '))).toBe(true);
    });

    it('fails closed for insecure HTTP endpoint by default', () => {
        process.env.OR3_STORAGE_S3_REGION = 'us-east-1';
        process.env.OR3_STORAGE_S3_BUCKET = 'bucket';
        process.env.OR3_STORAGE_S3_ACCESS_KEY_ID = 'ak';
        process.env.OR3_STORAGE_S3_SECRET_ACCESS_KEY = 'sk';
        process.env.OR3_STORAGE_S3_ENDPOINT = 'http://localhost:9000';

        const diagnostics = validateS3StorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(false);
        expect(diagnostics.errors).toContain(
            'OR3_STORAGE_S3_ENDPOINT must use HTTPS unless OR3_STORAGE_S3_ALLOW_INSECURE_HTTP=true is explicitly set.'
        );
    });

    it('allows explicit insecure HTTP endpoint override for local dev', () => {
        process.env.OR3_STORAGE_S3_REGION = 'us-east-1';
        process.env.OR3_STORAGE_S3_BUCKET = 'bucket';
        process.env.OR3_STORAGE_S3_ACCESS_KEY_ID = 'ak';
        process.env.OR3_STORAGE_S3_SECRET_ACCESS_KEY = 'sk';
        process.env.OR3_STORAGE_S3_ENDPOINT = 'http://localhost:9000';
        process.env.OR3_STORAGE_S3_ALLOW_INSECURE_HTTP = 'true';

        const diagnostics = validateS3StorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(true);
    });
});
