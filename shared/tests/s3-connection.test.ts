import { describe, expect, it } from 'vitest';
import {
  isComplete,
  readConnection,
  requireComplete,
  toFolderPrefix,
  type ConnectionSide,
  type S3Connection,
} from '#shared/s3/connection.ts';
import { explainS3Error, isRetryable } from '#shared/s3/errors.ts';
import { detectProvider, normalizeEndpoint, regionFromEndpoint } from '#shared/s3/providers.ts';

const SIDE: ConnectionSide = {
  label: 'Source',
  flagPrefix: 'from-',
  envPrefix: 'FROM_S3_',
  readAwsEnv: false,
  prefixIsFolder: true,
  writable: false,
};
const saved: S3Connection = {
  provider: 'r2',
  endpoint: 'https://acc.r2.cloudflarestorage.com',
  region: 'auto',
  pathStyle: true,
  accessKeyId: 'saved-key',
  secretAccessKey: 'saved-secret',
  bucket: 'saved-bucket',
  prefix: 'db/',
};

describe('endpoints', () => {
  it.each([
    ['localhost:9000', 'http://localhost:9000'],
    ['192.168.1.5:9000/', 'http://192.168.1.5:9000'],
    ['s3.example.com', 'https://s3.example.com'],
    ['http://x.example.com//', 'http://x.example.com'],
  ])('%s -> %s', (input, expected) => expect(normalizeEndpoint(input)).toBe(expected));

  it('knows the provider and region of well-known addresses', () => {
    expect(detectProvider('https://fra1.digitaloceanspaces.com')).toBe('do');
    expect(regionFromEndpoint('https://fra1.digitaloceanspaces.com')).toBe('fra1');
    expect(detectProvider('localhost:9000')).toBe('minio');
    expect(detectProvider(undefined)).toBe('aws');
    expect(detectProvider('https://s3.example.com')).toBe('other');
  });
});

describe('readConnection', () => {
  it('prefers options over the environment, and splits bucket/folder', () => {
    const env = { FROM_S3_BUCKET: 'env', FROM_S3_ACCESS_KEY_ID: 'env-key', FROM_S3_SECRET_ACCESS_KEY: 'env-secret' };
    expect(readConnection({ fromBucket: 's3://cli/db/new' }, SIDE, undefined, env)).toMatchObject({
      bucket: 'cli',
      prefix: 'db/new/',
      accessKeyId: 'env-key',
      provider: 'aws',
    });
  });

  it('never mixes the environment into a saved connection', () => {
    const env = {
      FROM_S3_ENDPOINT: 'http://evil',
      FROM_S3_ACCESS_KEY_ID: 'x',
      FROM_S3_BUCKET: 'x',
      FROM_S3_PREFIX: 'x',
    };
    expect(readConnection({}, SIDE, saved, env)).toEqual(saved);
  });

  it('drops the saved folder when another bucket is given', () => {
    const { bucket, prefix } = readConnection({ fromBucket: 'other' }, SIDE, saved, {});
    expect({ bucket, prefix }).toEqual({ bucket: 'other', prefix: undefined });
  });

  it('understands FORCE_PATH_STYLE=false', () => {
    const env = { FROM_S3_ENDPOINT: 'localhost:9000', FROM_S3_FORCE_PATH_STYLE: 'false' };
    expect(readConnection({}, SIDE, undefined, env).pathStyle).toBe(false);
  });

  it('says which option is missing', () => {
    const draft = readConnection({ fromBucket: 'b', fromAccessKey: 'k' }, SIDE, undefined, {});
    expect(isComplete(draft)).toBe(false);
    expect(() => requireComplete(draft, SIDE)).toThrow(
      expect.objectContaining({ hint: expect.stringContaining('--from-secret-key') as string }),
    );
    expect(() => readConnection({ fromProvider: 'nope' }, SIDE, undefined, {})).toThrow(/--from-provider "nope"/);
  });

  it('treats a plain prefix as a folder', () => {
    expect(['db', '/db/', 'dump.sql', '', undefined].map(toFolderPrefix)).toEqual([
      'db/',
      'db/',
      'dump.sql',
      undefined,
      undefined,
    ]);
  });
});

describe('S3 errors', () => {
  it('explains the common ones', () => {
    expect(explainS3Error({ name: 'NoSuchBucket', message: 'x' }).hint).toMatch(/No bucket/);
    expect(explainS3Error({ code: 'ECONNREFUSED', message: '' }).hint).toMatch(/Is the server running/);
  });

  it('retries network and server errors only', () => {
    const status = (httpStatusCode: number) => ({ $metadata: { httpStatusCode } });
    expect([{}, status(503), status(429), status(403), { name: 'AbortError' }].map(isRetryable)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});
