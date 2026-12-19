import { describe, expect, it } from 'vitest';
import { assertValidWorkspaceId, buildS3ObjectKey, isS3NotFoundError, sanitizeDownloadFilename } from '../s3-keys';

describe('s3 keys', () => {
    it('bounds workspace identifiers before they become object keys', () => {
        expect(() => assertValidWorkspaceId('w'.repeat(256))).not.toThrow();
        for (const value of ['w'.repeat(257), '', '../x', 'a/b', 'a b', 'ws\u0000']) {
            expect(() => assertValidWorkspaceId(value)).toThrow(expect.objectContaining({ statusCode: 400 }));
        }
        expect(() => buildS3ObjectKey({ keyPrefix: '', workspaceId: 'w'.repeat(257), hash: 'a'.repeat(64) }))
            .toThrow(expect.objectContaining({ statusCode: 400 }));
    });

    it.each([
        [{ name: 'NotFound' }, true],
        [{ name: 'NoSuchKey' }, true],
        [{ Code: 'NoSuchKey' }, true],
        [{ $metadata: { httpStatusCode: 404 } }, true],
        [{ name: 'NoSuchVersion', $metadata: { httpStatusCode: 404 } }, true],
        [{ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }, false],
        [{ $metadata: { httpStatusCode: 412 } }, false],
        [new Error('NotFound'), false],
        [null, false],
        ['NotFound', false],
    ])('classifies %j as not found: %s', (error, expected) => {
        expect(isS3NotFoundError(error)).toBe(expected);
    });

    it.each([
        ['a pair split by truncation', 'a'.repeat(179) + '\uD83D', 'a'.repeat(179)],
        ['a lone high surrogate', '\uD800', 'download'],
        ['a lone low surrogate', 'x\uDC00.txt', 'x.txt'],
        ['an intact pair at the limit', 'a'.repeat(179) + '\uD83D\uDE00!', 'a'.repeat(179) + '\uD83D\uDE00'],
        ['separators and controls', '../a/b\\c\u0007.txt', '.._a_b_c_.txt'],
        ['only dots', '..', 'download'],
        ['a non-string', undefined, 'download'],
    ])('sanitizes a download filename with %s', (_label, value, expected) => {
        const result = sanitizeDownloadFilename(value);
        expect(result).toBe(expected);
        expect(() => encodeURIComponent(result)).not.toThrow();
    });
});
