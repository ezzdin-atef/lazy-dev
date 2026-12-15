import { describe, expect, it } from 'vitest';
import { transferOptionsSchema } from '../../lib/schemas/transfer.schema.ts';
import {
  accountPath,
  nextcloudLocation,
  parseServerUrl,
  revealObscured,
  webdavUrl,
} from '../../lib/services/nextcloud/location.ts';
import {
  describePermissions,
  matchSharee,
  parseExpiry,
  permissionBits,
  type Sharee,
} from '../../lib/services/nextcloud/shares.ts';
import { toRemoteInfo } from '../../lib/services/remote.service.ts';
import { buildTransferCommand } from '../../lib/services/transfer.service.ts';
import { classifyRcloneError } from '../../lib/utils/rclone-errors.ts';

describe('server address', () => {
  it.each([
    ['cloud.example.com', 'https://cloud.example.com'],
    ['cloud.example.com:8443/', 'https://cloud.example.com:8443'],
    ['https://cloud.example.com:8443/index.php/apps/files/?dir=/x', 'https://cloud.example.com:8443'],
    ['https://cloud.example.com/apps/files/files/12?dir=/', 'https://cloud.example.com'],
    ['https://example.com/nextcloud/remote.php/dav/files/me/', 'https://example.com/nextcloud'],
    ['https://example.com/apps-cloud/login', 'https://example.com/apps-cloud'],
    ['http://localhost:8080', 'http://localhost:8080'],
  ])('%s -> %s', (input, expected) => {
    expect(parseServerUrl(input)).toBe(expected);
  });

  it.each(['', '   ', 'ftp://example.com', 'not a host'])('rejects "%s"', (input) => {
    expect(() => parseServerUrl(input)).toThrow(/not a server address/);
  });
});

describe('remote config', () => {
  const cfg = (url: string) => ({ type: 'webdav', vendor: 'nextcloud', url, user: 'me@example.com', pass: 'x' });

  it('round-trips the account id and sub-folder', () => {
    const url = webdavUrl('https://example.com:8443/nc', 'sara ali@x');
    expect(nextcloudLocation(cfg(url))).toEqual({
      base: 'https://example.com:8443/nc',
      userId: 'sara ali@x',
      rootDir: '',
    });
    const loc = nextcloudLocation(cfg(`${url}My%20Work/`))!;
    expect(loc.rootDir).toBe('/My Work');
    expect(accountPath(loc, 'a/b.txt')).toBe('/My Work/a/b.txt');
    expect(accountPath({ rootDir: '' }, '/a')).toBe('/a');
    expect(accountPath({ rootDir: '' }, '')).toBe('/');
  });

  it('ignores other WebDAV servers and remotes', () => {
    expect(nextcloudLocation({ ...cfg('https://x/remote.php/webdav/'), vendor: 'owncloud' })).toBeUndefined();
    expect(nextcloudLocation({ type: 'sftp', host: 'x' })).toBeUndefined();
    expect(nextcloudLocation(cfg('https://x/remote.php/webdav/'))?.userId).toBeUndefined();
  });

  it('shows host and port without the password', () => {
    const info = toRemoteInfo('c', cfg('https://example.com:8443/remote.php/dav/files/me/'));
    expect(info).toMatchObject({ host: 'example.com', port: '8443', user: 'me@example.com' });
    expect(info.safeConfig.pass).toBe('(set)');
  });

  it('reads passwords obscured by rclone', () => {
    // Made with: rclone obscure test-pass
    expect(revealObscured('Aovu1ppzCXms54wXOiVy1h8oUEs-BTjceg')).toBe('test-pass');
    expect(() => revealObscured('short')).toThrow(/not readable/);
  });
});

describe('shares', () => {
  it('maps roles to permissions', () => {
    expect(permissionBits('view', true)).toBe(1);
    expect(permissionBits('edit', false)).toBe(3);
    expect(permissionBits('edit', true, true)).toBe(31);
    expect(describePermissions(1)).toBe('view only');
    expect(describePermissions(31)).toBe('view, edit, create, delete, reshare');
  });

  it('parses expiry dates', () => {
    const now = new Date(2026, 11, 15, 23, 30);
    expect(parseExpiry('30d', now)).toBe('2027-01-14');
    expect(parseExpiry('2027-01-31', now)).toBe('2027-01-31');
    expect(parseExpiry('none', now)).toBe('');
    for (const bad of ['2027-02-30', '2026-12-15', '0d', 'soon', ''])
      expect(() => parseExpiry(bad, now), bad).toThrow();
  });

  it('only accepts exact, unambiguous people', () => {
    const p = (id: string, label: string, extra?: string): Sharee => ({ kind: 'user', id, label, extra });
    const people = [
      p('omar.adel', 'Omar Adel', 'omar@x.com'),
      p('omar.adel2', 'Omar Adel'),
      p('mona.said', 'Mona Said'),
    ];
    expect(matchSharee(people, 'OMAR.ADEL').id).toBe('omar.adel');
    expect(matchSharee(people, 'omar@x.com').id).toBe('omar.adel');
    expect(matchSharee(people, 'mona said').id).toBe('mona.said');
    expect(() => matchSharee(people, 'Omar Adel')).toThrow(/Several/);
    expect(() => matchSharee([people[2]!], 'mon')).toThrow(/No exact match/);
  });
});

describe('transfers and errors', () => {
  const build = (remoteType: string) =>
    buildTransferCommand(
      {
        direction: 'upload',
        remote: 'Cloud',
        sourceBase: '/x',
        entries: [],
        destination: 'Builds',
        options: transferOptionsSchema.parse({ streams: 4, nextcloudChunkSize: '50Mi' }),
      },
      { features: { flags: new Set(), multiThreadUpload: true, jsonLog: true }, remoteType },
    );

  it('passes the chunk size only to WebDAV remotes', () => {
    const { args, warnings } = build('webdav');
    expect(args[args.indexOf('--webdav-nextcloud-chunk-size') + 1]).toBe('50Mi');
    expect(warnings.join()).toMatch(/one stream per file/);
    expect(build('sftp').args).not.toContain('--webdav-nextcloud-chunk-size');
  });

  it.each([
    ['couldn\'t list files: "401 Unauthorized"', 'AUTH_FAILED'],
    ['tls: failed to verify certificate: x509: certificate signed by unknown authority', 'TLS'],
    ['Put "x": 507 Insufficient Storage', 'DISK_FULL'],
    ['mkdir failed: 403 Forbidden', 'PERMISSION_DENIED'],
  ])('classifies %s', (text, code) => {
    expect(classifyRcloneError(text).code).toBe(code);
  });
});
