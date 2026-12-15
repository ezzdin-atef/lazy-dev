import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { recommendPreset } from '../../lib/services/benchmark.service.ts';
import { findChecksum, assetFor } from '../../lib/services/installer.service.ts';
import { parseFlags, parseVersion, versionAtLeast } from '../../lib/services/rclone.service.ts';
import { classifyRcloneError } from '../../lib/utils/rclone-errors.ts';
import { displayWidth, formatBytes, formatDuration, isBwLimit, parseSize, truncate } from '#shared/utils/format.ts';
import { redact } from '../../lib/utils/logger.ts';
import { cleanLocalPath, joinRemote, normalizeRemotePath, remoteParent } from '../../lib/utils/paths.ts';

describe('format', () => {
  it('formats bytes, durations and sizes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 ** 3)).toBe('1.0 GB');
    expect(formatDuration(252_000)).toBe('04m 12s');
    expect(formatDuration(3_723_000)).toBe('1h 02m 03s');
    expect(parseSize('50M')).toBe(50 * 1024 * 1024);
    expect(parseSize('1.5G')).toBe(1.5 * 1024 ** 3);
    expect(parseSize('nope')).toBeNull();
    expect(isBwLimit('10M')).toBe(true);
    expect(isBwLimit('10M:2M')).toBe(true);
  });

  it('measures emoji as double width and truncates', () => {
    expect(displayWidth('🚀 Go')).toBe(5);
    expect(displayWidth('\x1b[31mred\x1b[0m')).toBe(3);
    expect(truncate('abcdefgh', 5)).toBe('abcd…');
  });
});

describe('paths', () => {
  it('normalises remote paths', () => {
    expect(normalizeRemotePath('/home//user/./x/')).toBe('/home/user/x');
    expect(normalizeRemotePath('~/www')).toBe('www');
    expect(normalizeRemotePath('a/../b')).toBe('b');
    expect(normalizeRemotePath('/../x')).toBe('/x');
    expect(normalizeRemotePath('C:\\x\\y')).toBe('C:/x/y');
    expect(joinRemote('/home/user', 'my dir')).toBe('/home/user/my dir');
    expect(joinRemote('', 'a')).toBe('a');
    expect(joinRemote('/', 'a')).toBe('/a');
    expect(remoteParent('/a/b')).toBe('/a');
    expect(remoteParent('/a')).toBe('/');
    expect(remoteParent('a')).toBe('');
    expect(remoteParent('')).toBeNull();
  });

  it('cleans pasted local paths', () => {
    const cwd = path.resolve('/work');
    expect(cleanLocalPath('"./out dir"', cwd)).toBe(path.join(cwd, 'out dir'));
    expect(cleanLocalPath("& 'x y'", cwd)).toBe(path.join(cwd, 'x y'));
    expect(cleanLocalPath('', cwd)).toBe(cwd);
  });
});

describe('rclone parsing', () => {
  it('parses versions and flags', () => {
    const v = parseVersion('rclone v1.76.1\n- os/version: x')!;
    expect(v).toMatchObject({ major: 1, minor: 76, patch: 1 });
    expect(versionAtLeast(v, 1, 64)).toBe(true);
    expect(versionAtLeast(parseVersion('rclone v1.63.0')!, 1, 64)).toBe(false);
    const flags = parseFlags('  -P, --progress   Show progress\n      --multi-thread-streams int   x\n');
    expect(flags.has('progress')).toBe(true);
    expect(flags.has('multi-thread-streams')).toBe(true);
  });

  it('finds checksums in SHA256SUMS', () => {
    const sums = `-----BEGIN PGP SIGNED MESSAGE-----\n\n${'a'.repeat(64)}  rclone-v1.76.1-windows-amd64.zip\n${'b'.repeat(64)}  rclone-v1.76.1-linux-amd64.zip\n`;
    expect(findChecksum(sums, 'rclone-v1.76.1-linux-amd64.zip')).toBe('b'.repeat(64));
    expect(findChecksum(sums, 'missing.zip')).toBeUndefined();
    expect(assetFor('1.76.1', 'win32', 'x64').file).toBe('rclone-v1.76.1-windows-amd64.zip');
    expect(assetFor('v1.76.1', 'darwin', 'arm64').url).toBe(
      'https://downloads.rclone.org/v1.76.1/rclone-v1.76.1-osx-arm64.zip',
    );
  });
});

describe('error classification', () => {
  it.each([
    ['ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password]', 'AUTH_FAILED'],
    ['ssh: handshake failed: knownhosts: key is unknown', 'HOST_KEY'],
    ['dial tcp 10.0.0.1:22: connect: connection refused', 'CONNECTION_REFUSED'],
    ['No connection could be made because the target machine actively refused it.', 'CONNECTION_REFUSED'],
    ['dial tcp 10.0.0.1:22: i/o timeout', 'TIMEOUT'],
    ['directory not found', 'REMOTE_NOT_FOUND'],
    ['sftp: "permission denied" (SSH_FX_PERMISSION_DENIED)', 'PERMISSION_DENIED'],
    ['write: There is not enough space on the disk.', 'DISK_FULL'],
    ['Error: unknown flag: --sftp-concurrency', 'UNSUPPORTED_FLAG'],
    ['read: connection reset by peer', 'NETWORK'],
    ['unable to decrypt configuration and not allowed to ask for password', 'CONFIG_ENCRYPTED'],
    ['didn\'t find section in config file ("nope")', 'REMOTE_UNKNOWN'],
    ['something odd', 'UNKNOWN'],
  ])('%s -> %s', (text, code) => {
    expect(classifyRcloneError(text).code).toBe(code);
  });
});

describe('redaction', () => {
  it('masks credential-looking values', () => {
    expect(redact('pass=hunter2 user=bob')).toBe('pass=*** user=bob');
    expect(redact('RCLONE_CONFIG_PASS=abc')).toBe('RCLONE_CONFIG_PASS=***');
  });
});

describe('benchmark recommendation', () => {
  it('prefers fewer streams when within 10% of the best', () => {
    const r = recommendPreset([
      { direction: 'upload', streams: 1, bytes: 1, elapsedMs: 1, speed: 50 },
      { direction: 'upload', streams: 4, bytes: 1, elapsedMs: 1, speed: 95 },
      { direction: 'upload', streams: 8, bytes: 1, elapsedMs: 1, speed: 100 },
    ])!;
    expect(r.streams).toBe(4);
    expect(r.preset).toBe('Fast');
  });

  it('does not assume more streams are faster', () => {
    const r = recommendPreset([
      { direction: 'upload', streams: 1, bytes: 1, elapsedMs: 1, speed: 100 },
      { direction: 'upload', streams: 8, bytes: 1, elapsedMs: 1, speed: 60 },
    ])!;
    expect(r.preset).toBe('Standard');
  });

  it('returns null when everything failed', () => {
    expect(
      recommendPreset([{ direction: 'upload', streams: 1, bytes: 1, elapsedMs: 1, speed: 0, error: 'x' }]),
    ).toBeNull();
  });
});
