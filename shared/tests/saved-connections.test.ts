import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { savedS3Connections, type S3Connection } from '#shared/s3/connection.ts';

const connection = (bucket: string): S3Connection => ({
  provider: 'minio',
  endpoint: 'http://localhost:9000',
  region: 'us-east-1',
  pathStyle: true,
  accessKeyId: 'key',
  secretAccessKey: 'secret',
  bucket,
});

describe('saved connections', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-dev-'));
    process.env.MY_SCRIPTS_HOME = home;
  });
  afterEach(() => {
    delete process.env.MY_SCRIPTS_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('keeps connections between runs, last used first', () => {
    savedS3Connections().save('Old', connection('a'), new Date('2026-01-01'));
    savedS3Connections().save('New', connection('b'), new Date('2026-02-01'));
    expect(
      savedS3Connections()
        .list()
        .map((item) => item.name),
    ).toEqual(['New', 'Old']);
    expect(savedS3Connections().require('old').settings).toEqual(connection('a'));
    expect(savedS3Connections().file).toBe(path.join(home, 's3', 'connections.json'));
  });

  it('replaces by name, whatever the case, and removes', () => {
    const saved = savedS3Connections();
    saved.save('Work', connection('a'));
    saved.save('work', connection('b'));
    expect(saved.list().map((item) => item.settings.bucket)).toEqual(['b']);
    saved.remove('WORK');
    expect(saved.list()).toEqual([]);
  });

  it('knows what is saved already, and renames', () => {
    const saved = savedS3Connections();
    saved.save('Work', connection('a'));
    expect(saved.has({ ...connection('a'), prefix: undefined })).toBe(true);
    expect(saved.has(connection('b'))).toBe(false);
    saved.rename('work', 'Office');
    expect(saved.list().map((item) => [item.name, item.settings.bucket])).toEqual([['Office', 'a']]);
  });

  it('names the saved ones when the name is wrong', () => {
    savedS3Connections().save('Work', connection('a'));
    expect(() => savedS3Connections().require('wrok')).toThrow(
      expect.objectContaining({ code: 'USAGE', hint: expect.stringContaining('Work') as string }),
    );
  });
});
