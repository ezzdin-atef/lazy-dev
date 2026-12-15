import { describe, expect, it } from 'vitest';
import type { S3Connection } from '#shared/s3/connection.ts';
import { isSameServer, partSizeFor } from '../lib/copy-object.ts';
import { pathFilter } from '../lib/path-filter.ts';

const paths = ['db/x.sql', 'db/2026/y.sql', 'db/2026/y.gz', 'logs/app.log', 'my-logs/z.log'];
const keep = (include: string[], exclude: string[] = []): string[] => paths.filter(pathFilter(include, exclude));

describe('pathFilter', () => {
  it.each([
    ['logs/', ['logs/app.log']],
    ['*.GZ', ['db/2026/y.gz']],
    ['db/*.sql', ['db/x.sql']],
    ['db/**/*.sql', ['db/x.sql', 'db/2026/y.sql']],
    ['2026', ['db/2026/y.sql', 'db/2026/y.gz']],
  ])('%s', (pattern, expected) => expect(keep([pattern])).toEqual(expected));

  it('keeps everything by default, and exclude wins', () => {
    expect(keep([])).toEqual(paths);
    expect(keep(['db/'], ['*.gz'])).toEqual(['db/x.sql', 'db/2026/y.sql']);
  });
});

describe('copying', () => {
  const a: S3Connection = { provider: 'aws', region: 'eu-west-1', pathStyle: false, bucket: 'a', accessKeyId: 'k' };

  it('lets the server copy only with the same server and key', () => {
    expect(isSameServer(a, { ...a, bucket: 'b' })).toBe(true);
    expect(isSameServer(a, { ...a, region: 'us-east-1' })).toBe(false);
    expect(isSameServer(a, { ...a, accessKeyId: 'other' })).toBe(false);
  });

  it('stays below 10,000 parts', () => {
    const tb = 1024 ** 4;
    expect(partSizeFor(1)).toBe(8 * 1024 * 1024);
    expect((5 * tb) / partSizeFor(5 * tb)).toBeLessThan(10_000);
  });
});
