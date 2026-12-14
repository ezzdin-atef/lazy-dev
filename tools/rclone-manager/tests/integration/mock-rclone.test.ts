import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { transferOptionsSchema } from '../../src/schemas/transfer.schema.js';
import { RcloneService } from '../../src/services/rclone.service.js';
import { RemoteFsService } from '../../src/services/remote-fs.service.js';
import { RemoteService } from '../../src/services/remote.service.js';
import { buildTransferCommand, runTransfer } from '../../src/services/transfer.service.js';
import { AppError } from '../../src/utils/errors.js';

const MOCK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'mock-rclone.mjs');
const savedEnv = { ...process.env };
let logFile: string;

function mockRclone(): RcloneService {
  return new RcloneService(process.execPath, { prefixArgs: [MOCK] });
}

function calls(): string[][] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as string[]);
}

beforeEach(() => {
  logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rm-mock-')), 'calls.log');
  process.env.MOCK_LOG = logFile;
});
afterEach(() => {
  process.env = { ...savedEnv };
});

describe('rclone service with a mock rclone', () => {
  it('detects version and features', async () => {
    const f = await mockRclone().features();
    expect(f.version.raw).toBe('v1.66.0');
    expect(f.multiThreadUpload).toBe(true);
    expect(f.flags.has('use-json-log')).toBe(true);
  });

  it('never lets rclone wait for a config password prompt', async () => {
    const r = mockRclone();
    expect(r.env().RCLONE_ASK_PASSWORD).toBe('false');
    process.env.MOCK_ENCRYPTED = '1';
    await expect(new RemoteService(r).dump()).rejects.toMatchObject({ code: 'CONFIG_ENCRYPTED' });
    r.setConfigPassword('right');
    await expect(new RemoteService(r).dump()).resolves.toHaveProperty('WNH UAT');
    // the password went through the environment, not the arguments
    expect(calls().flat().join(' ')).not.toContain('right');
  });

  it('lists remotes without exposing secrets', async () => {
    const list = await new RemoteService(mockRclone()).list();
    expect(list.map((r) => r.name).sort()).toEqual(['WNH UAT', 'backups'].sort());
    const wnh = list.find((r) => r.name === 'WNH UAT')!;
    expect(wnh).toMatchObject({ type: 'sftp', host: '10.0.0.5', port: '2222', user: 'deploy', hasPassword: true });
    expect(JSON.stringify(list)).not.toMatch(/OBSCUREDxyz|SECRET/);
  });

  it('reports unknown remotes helpfully', async () => {
    await expect(new RemoteService(mockRclone()).get('nope')).rejects.toMatchObject({ code: 'REMOTE_UNKNOWN' });
  });

  it('lists remote directories with lsjson, folders first', async () => {
    const entries = await new RemoteFsService(mockRclone()).list('WNH UAT', '/var/www');
    expect(entries.map((e) => e.name)).toEqual(['alpha', 'Beta.bin', 'zeta.txt']);
    expect(entries[0]!.path).toBe('/var/www/alpha');
    const lsCall = calls().find((c) => c[0] === 'lsjson')!;
    expect(lsCall[1]).toBe('WNH UAT:/var/www');
  });

  it('classifies listing errors', async () => {
    process.env.MOCK_LS_ERROR = 'ssh: handshake failed: ssh: unable to authenticate';
    const err = await new RemoteFsService(mockRclone()).list('WNH UAT', '').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('AUTH_FAILED');
    expect((err as AppError).hint).toMatch(/password|key/i);
  });

  const spec = () => ({
    direction: 'upload' as const,
    remote: 'WNH UAT',
    sourceBase: os.tmpdir(),
    entries: [{ name: 'out.zip', isDir: false }],
    destination: '/home/user/wnh-6080',
    options: transferOptionsSchema.parse({ streams: 8, transfers: 8, preset: 'High Performance' }),
  });

  it('runs a transfer and tracks progress from JSON stats', async () => {
    const r = mockRclone();
    const features = await r.features();
    const built = buildTransferCommand(spec(), { features, remoteType: 'sftp' });
    const updates: number[] = [];
    const res = await runTransfer(r, built, {
      expected: { bytes: 3000, files: 2 },
      onUpdate: (s) => updates.push(s.bytes),
    });
    expect(res.status).toBe('success');
    expect(res.state.bytes).toBe(3000);
    expect(res.state.transfersDone).toBe(2);
    expect(res.state.completedFiles).toEqual(['a.bin', 'b.txt']);
    expect(updates.length).toBeGreaterThanOrEqual(3);
    const copyCall = calls().find((c) => c[0] === 'copy')!;
    expect(copyCall).toContain('WNH UAT:/home/user/wnh-6080');
    expect(copyCall[copyCall.indexOf('--multi-thread-streams') + 1]).toBe('8');
  });

  it('reports failures with a classified error and retry count', async () => {
    process.env.MOCK_COPY_FAIL = 'sftp: "permission denied" (SSH_FX_PERMISSION_DENIED)';
    const r = mockRclone();
    const built = buildTransferCommand(spec(), { features: await r.features(), remoteType: 'sftp' });
    const res = await runTransfer(r, built, { expected: { bytes: 3000, files: 2 } });
    expect(res.status).toBe('failed');
    expect(res.error?.code).toBe('PERMISSION_DENIED');
    expect(res.state.retries).toBe(1);
    expect(res.state.failedFiles).toEqual(['a.bin']);
  });

  it('cancels safely', async () => {
    process.env.MOCK_STEPS = '50';
    process.env.MOCK_DELAY = '50';
    const r = mockRclone();
    const built = buildTransferCommand(spec(), { features: await r.features(), remoteType: 'sftp' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const res = await runTransfer(r, built, { expected: { bytes: 3000, files: 2 }, signal: controller.signal });
    expect(res.status).toBe('cancelled');
    expect(res.state.bytes).toBeLessThan(3000);
  });

  it('measures sources with size --json and the same filters', async () => {
    const r = mockRclone();
    const s = {
      ...spec(),
      entries: [
        { name: 'a', isDir: true },
        { name: 'b', isDir: false },
      ],
    };
    const built = buildTransferCommand(s, { features: await r.features(), remoteType: 'sftp' });
    const size = await new RemoteFsService(r).size(built.source, built.filterArgs);
    expect(size).toEqual({ count: 2, bytes: 3000 });
    const sizeCall = calls().find((c) => c[0] === 'size')!;
    expect(sizeCall).toContain('+ /a/**');
  });
});
