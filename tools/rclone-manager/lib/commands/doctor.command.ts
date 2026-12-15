import fs from 'node:fs';
import type { Command } from 'commander';
import { createBaseContext, locateRclone } from '../app/context.ts';
import { findRcloneCandidates, versionAtLeast } from '../services/rclone.service.ts';
import { RemoteService } from '../services/remote.service.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { isInteractive } from '#shared/ui/prompts.ts';
import type { AppError } from '#shared/errors.ts';
import { logger } from '../utils/logger.ts';
import { runCommand } from './shared.ts';

type Level = 'ok' | 'warn' | 'fail';

function line(level: Level, name: string, detail: string, hint?: string): void {
  const mark = level === 'ok' ? c.ok(icon.check) : level === 'warn' ? c.warn(icon.warn) : c.err(icon.cross);
  out.line(`  ${mark} ${name.padEnd(22)} ${detail}`);
  if (hint) out.line(`    ${c.dim('→')} ${hint}`);
}

function writable(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Check the whole setup and say what to fix. Exit code 1 when something essential is broken. */
export async function doctor(): Promise<boolean> {
  const base = createBaseContext();
  let healthy = true;
  out.heading(`${icon.test} rclone-manager doctor`);

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  line(
    nodeMajor >= 22 ? 'ok' : 'fail',
    'Node.js',
    process.versions.node,
    nodeMajor >= 22 ? undefined : 'Node.js 22.22+ is required.',
  );
  line('ok', 'Platform', `${process.platform}/${process.arch}`);

  const candidates = findRcloneCandidates({ settingsPath: base.settings.get().rclonePath, managedBin: base.paths.bin });
  line(
    candidates.length ? 'ok' : 'fail',
    'rclone installations',
    candidates.length
      ? candidates.map((cd) => `${cd.path} ${c.dim(`(${cd.source})`)}`).join('\n' + ' '.repeat(27))
      : 'none found',
    candidates.length
      ? undefined
      : 'Run `rclone-manager` to download it, or install from https://rclone.org/downloads/.',
  );

  let ctxRclone;
  try {
    ctxRclone = isInteractive() || candidates.length ? await locateRclone(base) : undefined;
  } catch (err) {
    healthy = false;
    line('fail', 'rclone', (err as Error).message, (err as AppError).hint);
  }
  if (ctxRclone) {
    const { rclone, features } = ctxRclone;
    const v = features.version;
    const recent = versionAtLeast(v, 1, 64);
    line(
      recent ? 'ok' : 'warn',
      'rclone version',
      `${v.raw} at ${rclone.binary}`,
      recent ? undefined : 'Update to 1.64+ for multi-stream SFTP uploads.',
    );
    const wanted = [
      'use-json-log',
      'multi-thread-streams',
      'multi-thread-chunk-size',
      'sftp-concurrency',
      'sftp-chunk-size',
      'bwlimit',
    ];
    const missing = wanted.filter((f) => !features.flags.has(f));
    line(
      missing.length ? 'warn' : 'ok',
      'Supported flags',
      missing.length
        ? `missing: ${missing.join(', ')}`
        : `${features.flags.size} flags detected, all needed ones present`,
    );
    const cfgPath = await rclone.configFile().catch(() => undefined);
    line(cfgPath ? 'ok' : 'warn', 'rclone config file', cfgPath ?? 'unknown');
    try {
      const remotes = await new RemoteService(rclone).list();
      line('ok', 'Remotes', remotes.length ? remotes.map((r) => `${r.name} (${r.type})`).join(', ') : 'none yet');
    } catch (err) {
      const e = err as AppError;
      if (e.code === 'CONFIG_ENCRYPTED')
        line(
          'warn',
          'Remotes',
          'config is encrypted',
          'You will be asked for the config password, or set RCLONE_CONFIG_PASS.',
        );
      else {
        healthy = false;
        line('fail', 'Remotes', e.message, e.hint);
      }
    }
  }

  line(writable(base.paths.config) ? 'ok' : 'fail', 'Settings folder', base.paths.config);
  line(writable(base.paths.data) ? 'ok' : 'fail', 'Data folder', base.paths.data);
  line('ok', 'Log file', logger.path ?? c.dim('disabled'));
  line(
    isInteractive() ? 'ok' : 'warn',
    'Terminal',
    isInteractive()
      ? `interactive, ${process.stdout.columns}x${process.stdout.rows}`
      : 'not interactive (menus disabled; use command options)',
  );
  out.line();
  if (healthy) out.success('Everything needed is in place.');
  else out.fail('Some checks failed — see the hints above.');
  return healthy;
}

export function registerDoctor(program: Command): void {
  program
    .command('doctor')
    .description('Check rclone, configuration, folders and terminal support')
    .action(() =>
      runCommand(async () => {
        if (!(await doctor())) process.exitCode = 1;
      }),
    );
}
