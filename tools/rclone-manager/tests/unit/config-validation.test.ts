import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adoptLegacyFiles, legacyFolders, resolveAppPaths } from '../../lib/config/paths.ts';
import { BUILT_IN_PRESETS, findPreset } from '../../lib/config/presets.ts';
import { sftpRemoteInputSchema, remoteNameSchema } from '../../lib/schemas/remote.schema.ts';
import { settingsSchema } from '../../lib/schemas/settings.schema.ts';
import { transferOptionsSchema } from '../../lib/schemas/transfer.schema.ts';
import { HistoryService } from '../../lib/services/history.service.ts';
import { ProfileService } from '../../lib/services/profile.service.ts';
import { SettingsService } from '../../lib/services/settings.service.ts';
import { sftpParameters, toRemoteInfo } from '../../lib/services/remote.service.ts';
import { transferSpecSchema } from '../../lib/schemas/transfer.schema.ts';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-test-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('schemas', () => {
  it('applies transfer option defaults', () => {
    const o = transferOptionsSchema.parse({});
    expect(o).toMatchObject({ preset: 'Standard', streams: 1, transfers: 4, existing: 'different', dryRun: false });
  });

  it('rejects bad sizes, durations and limits', () => {
    expect(transferOptionsSchema.safeParse({ multiThreadCutoff: 'lots' }).success).toBe(false);
    expect(transferOptionsSchema.safeParse({ timeout: '5 minutes' }).success).toBe(false);
    expect(transferOptionsSchema.safeParse({ bwlimit: 'fast' }).success).toBe(false);
    expect(transferOptionsSchema.safeParse({ streams: 0 }).success).toBe(false);
    expect(
      transferOptionsSchema.safeParse({ multiThreadCutoff: '256Mi', timeout: '1m30s', bwlimit: '08:00,512k 19:00,off' })
        .success,
    ).toBe(true);
  });

  it('accepts remote names with spaces but not leading dashes', () => {
    expect(remoteNameSchema.safeParse('Web UAT').success).toBe(true);
    expect(remoteNameSchema.safeParse('-bad').success).toBe(false);
    expect(remoteNameSchema.safeParse('a:b').success).toBe(false);
  });

  it('validates SFTP input per auth method', () => {
    const base = { name: 'x', host: 'example.com', user: 'u', hostKey: 'none' as const };
    expect(sftpRemoteInputSchema.safeParse({ ...base, auth: 'password' }).success).toBe(false);
    expect(sftpRemoteInputSchema.safeParse({ ...base, auth: 'password', password: 'p' }).success).toBe(true);
    expect(sftpRemoteInputSchema.safeParse({ ...base, auth: 'key' }).success).toBe(false);
    expect(sftpRemoteInputSchema.safeParse({ ...base, auth: 'agent' }).success).toBe(true);
    expect(sftpRemoteInputSchema.safeParse({ ...base, host: 'bad host!', auth: 'agent' }).success).toBe(false);
    expect(sftpRemoteInputSchema.safeParse({ ...base, auth: 'agent', hostKey: 'known_hosts' }).success).toBe(false);
  });

  it('fills settings defaults from an empty object', () => {
    const s = settingsSchema.parse({});
    expect(s.defaultPreset).toBe('Standard');
    expect(s.history.maxEntries).toBe(500);
    expect(s.confirmBeforeTransfer).toBe(true);
  });
});

describe('sftp parameters', () => {
  it('maps password auth and clears key settings', () => {
    const p = sftpParameters(
      sftpRemoteInputSchema.parse({
        name: 'x',
        host: 'h',
        user: 'u',
        auth: 'password',
        password: 'pw',
        hostKey: 'none',
      }),
    );
    expect(p).toMatchObject({
      host: 'h',
      user: 'u',
      port: '22',
      pass: 'pw',
      key_file: '',
      key_use_agent: 'false',
      known_hosts_file: '',
    });
  });

  it('maps agent auth', () => {
    const p = sftpParameters(
      sftpRemoteInputSchema.parse({
        name: 'x',
        host: 'h',
        user: 'u',
        auth: 'agent',
        hostKey: 'known_hosts',
        knownHostsFile: '/k',
      }),
    );
    expect(p).toMatchObject({ key_use_agent: 'true', pass: '', known_hosts_file: '/k' });
  });

  it('hides secrets in remote info', () => {
    const info = toRemoteInfo('a', { type: 'sftp', host: 'h', pass: 'obscured', key_file_pass: 'x', user: 'u' });
    expect(info.safeConfig.pass).toBe('(set)');
    expect(info.safeConfig.key_file_pass).toBe('(set)');
    expect(info.safeConfig.host).toBe('h');
    expect(info.hasPassword).toBe(true);
    expect(info.port).toBe('22');
  });
});

describe('app paths', () => {
  it('honours RCLONE_MANAGER_HOME', () => {
    const p = resolveAppPaths({ RCLONE_MANAGER_HOME: dir });
    expect(p.config).toBe(path.resolve(dir));
    expect(p.bin).toBe(path.join(path.resolve(dir), 'bin'));
  });
  it('uses ~/.my-scripts by default', () => {
    const p = resolveAppPaths({}, dir);
    expect(p.config).toBe(path.join(dir, '.my-scripts', 'rclone-manager'));
    expect(p.data).toBe(p.config);
  });
  it('copies files from the old folders once, keeping the originals', () => {
    const folders = legacyFolders({ APPDATA: path.join(dir, 'R'), LOCALAPPDATA: path.join(dir, 'L') }, 'win32');
    for (const f of folders) fs.mkdirSync(f, { recursive: true });
    fs.writeFileSync(path.join(folders[0]!, 'settings.json'), '{"defaultRemote":"Old"}');
    fs.writeFileSync(path.join(folders[1]!, 'history.json'), '{}');
    const root = resolveAppPaths({}, dir).config;
    expect(adoptLegacyFiles(root, folders)).toEqual(['settings.json', 'history.json']);
    expect(new SettingsService(root).get().defaultRemote).toBe('Old');
    expect(fs.existsSync(path.join(folders[0]!, 'settings.json'))).toBe(true);
    expect(adoptLegacyFiles(root, folders)).toEqual([]);
  });
});

describe('stores', () => {
  it('persists settings and recovers from a corrupt file', () => {
    const s = new SettingsService(dir);
    s.update((x) => ({ ...x, defaultRemote: 'Web UAT' }));
    expect(new SettingsService(dir).get().defaultRemote).toBe('Web UAT');
    fs.writeFileSync(path.join(dir, 'settings.json'), '{ broken');
    expect(new SettingsService(dir).get().defaultRemote).toBeUndefined();
    expect(fs.readdirSync(dir).some((f) => f.startsWith('settings.json.broken-'))).toBe(true);
  });

  it('never remembers dry runs or filters as defaults', () => {
    const s = new SettingsService(dir);
    s.rememberTransferOptions(
      transferOptionsSchema.parse({ preset: 'Fast', streams: 4, dryRun: true, include: ['*.x'] }),
    );
    const d = s.defaultTransferOptions();
    expect(d.streams).toBe(4);
    expect(d.dryRun).toBe(false);
    expect(d.include).toEqual([]);
  });

  it('keeps recent paths unique and bounded', () => {
    const s = new SettingsService(dir);
    s.update((x) => ({ ...x, maxRecent: 2 }));
    s.addRecentSource('/a');
    s.addRecentSource('/b');
    s.addRecentSource('/a');
    s.addRecentSource('/c');
    expect(s.get().recent.sources).toEqual(['/c', '/a']);
  });

  it('applies history retention and filters', () => {
    const h = new HistoryService(dir, () => ({ maxEntries: 2, maxDays: 30 }));
    const spec = transferSpecSchema.parse({
      direction: 'upload',
      remote: 'r',
      sourceBase: '/s',
      destination: 'd',
      options: {},
    });
    const entry = (id: string, startedAt: string, status: 'success' | 'failed' = 'success') => ({
      id,
      direction: 'upload' as const,
      remote: 'r',
      source: '/s',
      destination: 'd',
      startedAt,
      endedAt: startedAt,
      durationMs: 1,
      bytes: 1,
      files: 1,
      avgSpeed: 1,
      status,
      spec,
    });
    const now = Date.now();
    h.add(entry('old', new Date(now - 40 * 86400000).toISOString()));
    h.add(entry('a', new Date(now - 2000).toISOString()));
    h.add(entry('b', new Date(now - 1000).toISOString(), 'failed'));
    h.add(entry('c', new Date(now).toISOString()));
    expect(h.list().map((e) => e.id)).toEqual(['c', 'b']);
    expect(h.list({ status: 'failed' }).map((e) => e.id)).toEqual(['b']);
    expect(h.clear()).toBe(2);
  });

  it('creates, duplicates and renames profiles', () => {
    const p = new ProfileService(dir);
    const spec = transferSpecSchema.parse({
      direction: 'upload',
      remote: 'Old',
      sourceBase: '/s',
      destination: 'd',
      options: {},
    });
    const prof = p.create('Deploy Web UAT', spec);
    expect(() => p.create('deploy web uat', spec)).toThrow(/already exists/);
    expect(p.duplicate(prof.id).name).toBe('Deploy Web UAT (copy)');
    expect(p.hasSpec({ ...spec, options: { ...spec.options, streams: 9 } })).toBe(true);
    expect(p.hasSpec({ ...spec, destination: 'elsewhere' })).toBe(false);
    p.update(prof.id, { lastRunAt: '2999-01-01T00:00:00.000Z' });
    expect(p.recent(1).map((x) => x.id)).toEqual([prof.id]);
    expect(p.renameRemote('Old', 'New')).toBe(2);
    expect(p.require('Deploy Web UAT').spec.remote).toBe('New');
    expect(() => p.require('nope')).toThrow(/No saved profile/);
  });
});

describe('presets', () => {
  it('has the documented built-ins', () => {
    expect(BUILT_IN_PRESETS.map((p) => [p.name, p.streams, p.transfers])).toEqual([
      ['Standard', 1, 4],
      ['Fast', 4, 4],
      ['High Performance', 8, 8],
      ['Maximum Performance', 16, 8],
    ]);
    expect(findPreset('high performance', [])?.streams).toBe(8);
  });
});
