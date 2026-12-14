import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { transferOptionsSchema, type TransferSpec } from '../../lib/schemas/transfer.schema.ts';
import {
  buildFilterRules,
  buildTransferCommand,
  escapeGlob,
  type BuildContext,
} from '../../lib/services/transfer.service.ts';

const ctx: BuildContext = {
  features: { flags: new Set(), multiThreadUpload: true, jsonLog: true },
  remoteType: 'sftp',
};
const opts = (o: Record<string, unknown> = {}) => transferOptionsSchema.parse(o);

function spec(partial: Partial<TransferSpec>): TransferSpec {
  return {
    direction: 'upload',
    remote: 'WNH UAT',
    sourceBase: path.resolve('/projects/wnh'),
    entries: [],
    destination: '/home/user/wnh-6080',
    options: opts(),
    ...partial,
  };
}

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

describe('buildTransferCommand', () => {
  it('always uses a non-destructive copy and keeps remote names with spaces as one argument', () => {
    const built = buildTransferCommand(spec({}), ctx);
    expect(built.args[0]).toBe('copy');
    expect(built.args[2]).toBe('WNH UAT:/home/user/wnh-6080');
    expect(built.args).not.toContain('sync');
    expect(built.args).not.toContain('move');
    expect(built.args).not.toContain('--delete-after');
  });

  it('copies the contents of the base directory when no entries are selected', () => {
    const built = buildTransferCommand(spec({}), ctx);
    expect(built.source).toBe(path.resolve('/projects/wnh'));
    expect(built.destination).toBe('WNH UAT:/home/user/wnh-6080');
    expect(built.filterArgs).toEqual([]);
  });

  it('keeps a single folder name at the destination', () => {
    const built = buildTransferCommand(spec({ entries: [{ name: 'out dir', isDir: true }] }), ctx);
    expect(built.source).toBe(path.join(path.resolve('/projects/wnh'), 'out dir'));
    expect(built.destination).toBe('WNH UAT:/home/user/wnh-6080/out dir');
  });

  it('copies a single file into the destination directory', () => {
    const built = buildTransferCommand(spec({ entries: [{ name: 'out.zip', isDir: false }] }), ctx);
    expect(built.source).toBe(path.join(path.resolve('/projects/wnh'), 'out.zip'));
    expect(built.destination).toBe('WNH UAT:/home/user/wnh-6080');
  });

  it('uses filter rules for several entries', () => {
    const built = buildTransferCommand(
      spec({
        entries: [
          { name: 'a.txt', isDir: false },
          { name: 'assets', isDir: true },
        ],
      }),
      ctx,
    );
    expect(built.source).toBe(path.resolve('/projects/wnh'));
    const rules = built.filterArgs.filter((_, i) => i % 2 === 1);
    expect(rules).toEqual(['+ /a.txt', '+ /assets/**', '- **']);
  });

  it('builds download paths from remote to local', () => {
    const built = buildTransferCommand(
      spec({
        direction: 'download',
        sourceBase: 'logs',
        destination: path.resolve('/tmp/dl'),
        entries: [{ name: 'app', isDir: true }],
      }),
      ctx,
    );
    expect(built.source).toBe('WNH UAT:logs/app');
    expect(built.destination).toBe(path.join(path.resolve('/tmp/dl'), 'app'));
  });

  it('maps transfer options to rclone flags', () => {
    const built = buildTransferCommand(
      spec({
        options: opts({
          streams: 8,
          transfers: 6,
          checkers: 12,
          multiThreadCutoff: '64M',
          multiThreadChunkSize: '16M',
          sftpConcurrency: 32,
          sftpChunkSize: '255k',
          bwlimit: '10M',
          retries: 5,
          connectTimeout: '30s',
          timeout: '5m',
          existing: 'skip',
          dryRun: true,
        }),
      }),
      ctx,
    );
    const a = built.args;
    expect(flagValue(a, '--multi-thread-streams')).toBe('8');
    expect(flagValue(a, '--transfers')).toBe('6');
    expect(flagValue(a, '--checkers')).toBe('12');
    expect(flagValue(a, '--multi-thread-cutoff')).toBe('64M');
    expect(flagValue(a, '--multi-thread-chunk-size')).toBe('16M');
    expect(flagValue(a, '--sftp-concurrency')).toBe('32');
    expect(flagValue(a, '--sftp-chunk-size')).toBe('255k');
    expect(flagValue(a, '--bwlimit')).toBe('10M');
    expect(flagValue(a, '--retries')).toBe('5');
    expect(flagValue(a, '--contimeout')).toBe('30s');
    expect(flagValue(a, '--timeout')).toBe('5m');
    expect(a).toContain('--ignore-existing');
    expect(a).toContain('--dry-run');
    expect(a).toContain('--use-json-log');
  });

  it.each([
    ['update', '--update'],
    ['always', '--ignore-times'],
  ] as const)('existing=%s adds %s', (existing, flag) => {
    expect(buildTransferCommand(spec({ options: opts({ existing }) }), ctx).args).toContain(flag);
  });

  it('skips sftp flags for other backends with a warning', () => {
    const built = buildTransferCommand(spec({ options: opts({ sftpConcurrency: 8 }) }), { ...ctx, remoteType: 's3' });
    expect(built.args).not.toContain('--sftp-concurrency');
    expect(built.warnings.join()).toMatch(/SFTP options were ignored/);
  });

  it('drops flags the installed rclone does not support', () => {
    const features = {
      flags: new Set(['transfers', 'checkers', 'use-json-log']),
      multiThreadUpload: false,
      jsonLog: true,
    };
    const built = buildTransferCommand(spec({ options: opts({ streams: 4 }) }), { features, remoteType: 'sftp' });
    expect(built.args).not.toContain('--multi-thread-streams');
    expect(built.warnings.some((w) => w.includes('multi-thread-streams'))).toBe(true);
    expect(built.warnings.some((w) => w.includes('1.64'))).toBe(true);
  });

  it('falls back to text stats when JSON logs are unsupported', () => {
    const features = { flags: new Set(['transfers', 'checkers', 'stats']), multiThreadUpload: true, jsonLog: false };
    const built = buildTransferCommand(spec({}), { features, remoteType: 'sftp' });
    expect(built.args).toContain('--stats-one-line');
    expect(built.args).not.toContain('--use-json-log');
  });

  it('never puts anything credential-like in the arguments', () => {
    const built = buildTransferCommand(spec({ options: opts({ streams: 4 }) }), ctx);
    expect(built.args.join(' ')).not.toMatch(/pass|password|key_file|token/i);
  });
});

describe('filters', () => {
  it('escapes glob characters in names', () => {
    expect(escapeGlob('file[1]*{x}?.txt')).toBe('file\\[1\\]\\*\\{x\\}\\?.txt');
  });

  it('puts user excludes first and closes with "- **" when including', () => {
    const rules = buildFilterRules(
      { entries: [], options: opts({ include: ['*.js'], exclude: ['node_modules/**'] }) },
      false,
    );
    expect(rules).toEqual(['- node_modules/**', '+ *.js', '- **']);
  });

  it('scopes include patterns to selected folders', () => {
    const rules = buildFilterRules(
      {
        entries: [
          { name: 'src', isDir: true },
          { name: 'README.md', isDir: false },
        ],
        options: opts({ include: ['*.ts'] }),
      },
      true,
    );
    expect(rules).toEqual(['+ /src/*.ts', '+ /src/**/*.ts', '+ /README.md', '- **']);
  });
});
