import cliProgress from 'cli-progress';
import type { AppContext } from '../../app/context.ts';
import {
  BENCH_DIR_PREFIX,
  recommendPreset,
  runBenchmark,
  type BenchDirection,
  type BenchmarkResult,
} from '../../services/benchmark.service.ts';
import { runConnectionChecks, type CheckStep } from '../../services/connection.service.ts';
import { percent } from '../../services/transfer.service.ts';
import { AppError } from '../../utils/errors.ts';
import { formatBytes, formatDuration, formatSpeed, parseSize } from '../../utils/format.ts';
import { displayRemotePath, normalizeRemotePath } from '../../utils/paths.ts';
import { pickRemoteDirectory } from '../browsers/remote-browser.ts';
import { makeTable } from '../components/table.ts';
import { c, icon, out } from '../components/theme.ts';
import { ask, askYesNo, choose, isInteractive } from '../prompts/common.ts';
import { pickRemote } from '../prompts/remote-picker.ts';

function printStep(s: CheckStep): void {
  const mark = s.skipped ? c.dim('–') : s.ok ? c.ok(icon.check) : c.err(icon.cross);
  const time = s.ms !== undefined ? c.dim(` (${s.ms} ms)`) : '';
  out.line(`  ${mark} ${s.name.padEnd(18)} ${s.skipped ? c.dim(s.detail) : s.detail}${time}`);
  if (!s.ok && s.hint) out.line(`    ${c.warn('→')} ${s.hint}`);
}

/** Run connection checks for one remote and remember the outcome. */
export async function testRemote(ctx: AppContext, name: string, opts: { writeTest?: boolean } = {}): Promise<boolean> {
  const info = await ctx.remotes.get(name);
  const meta = ctx.settings.remoteMeta(name);
  out.heading(`${icon.test} Testing ${name}`);
  const steps = await runConnectionChecks(info, ctx.rfs, {
    defaultDir: meta.defaultDir,
    writeTest: opts.writeTest,
    onStep: printStep,
  });
  const ok = steps.every((s) => s.ok);
  const failed = steps.find((s) => !s.ok);
  ctx.settings.setRemoteMeta(name, {
    lastStatus: ok ? 'ok' : 'failed',
    lastChecked: new Date().toISOString(),
    lastError: failed ? `${failed.name}: ${failed.detail}`.slice(0, 300) : undefined,
  });
  out.line();
  if (ok) out.success(`${name} is working.`);
  else out.fail(`${name} has a problem (${failed?.name}).`);
  return ok;
}

export async function offerConnectionTest(ctx: AppContext, name: string): Promise<void> {
  if (!isInteractive()) return;
  if (await askYesNo(`Test the connection to "${name}" now?`, true)) await testRemote(ctx, name);
}

export async function testConnectionMenu(ctx: AppContext, preselected?: string): Promise<void> {
  const name = preselected ?? (await pickRemote(ctx, { message: 'Which server do you want to test?' }));
  const what = await choose<string>('What should be tested?', [
    { name: 'Connectivity, login and directory access', value: 'basic' },
    { name: 'The above + write access (creates and removes a small temp file)', value: 'write' },
    { name: 'Upload / download speed benchmark', value: 'bench' },
  ]);
  if (what === 'bench') {
    await benchmarkWorkflow(ctx, { remote: name });
    return;
  }
  const ok = await testRemote(ctx, name, { writeTest: what === 'write' });
  if (ok && (await askYesNo('Run a speed benchmark too?', false))) await benchmarkWorkflow(ctx, { remote: name });
}

export interface BenchmarkCliOptions {
  remote?: string;
  size?: string;
  streams?: number[];
  directions?: BenchDirection[];
  dir?: string;
  yes?: boolean;
}

/** Interactive (or flag-driven) speed benchmark with a comparison table and a recommended preset. */
export async function benchmarkWorkflow(ctx: AppContext, cli: BenchmarkCliOptions = {}): Promise<BenchmarkResult[]> {
  const interactive = isInteractive() && !cli.yes;
  const remote =
    cli.remote ?? (isInteractive() ? await pickRemote(ctx, { message: 'Benchmark which server?' }) : undefined);
  if (!remote) throw new AppError('NOT_INTERACTIVE', 'Missing --remote');
  await ctx.remotes.get(remote);

  let sizeBytes = cli.size ? parseSize(cli.size) : null;
  if (cli.size && !sizeBytes) throw new AppError('INVALID_INPUT', `Invalid size "${cli.size}" (use e.g. 50M or 1G)`);
  if (!sizeBytes && interactive) {
    const v = await choose<string>(
      'Test file size',
      [
        { name: '10 MB  (quick)', value: '10M' },
        { name: '50 MB', value: '50M' },
        { name: '100 MB', value: '100M' },
        { name: '500 MB (slow links: takes a while)', value: '500M' },
        { name: 'Custom…', value: '' },
      ],
      { default: '50M' },
    );
    sizeBytes = parseSize(
      v || (await ask('Size (e.g. 200M, 1G):', { validate: (x) => (parseSize(x) ? true : 'Invalid size') })),
    );
  }
  sizeBytes ??= 50 * 1024 * 1024;

  let streams = cli.streams?.length ? cli.streams : undefined;
  if (!streams && interactive) {
    const { checkbox } = await import('@inquirer/prompts');
    streams = await checkbox<number>({
      message: 'Stream counts to compare',
      required: true,
      choices: [1, 2, 4, 8, 16].map((n) => ({ name: `${n}`, value: n, checked: n === 1 || n === 4 || n === 8 })),
    });
  }
  streams ??= [1, 4, 8];

  let directions = cli.directions?.length ? cli.directions : undefined;
  if (!directions && interactive) {
    const d = await choose<string>('Directions', [
      { name: 'Upload and download', value: 'both' },
      { name: 'Upload only', value: 'upload' },
      { name: 'Download only', value: 'download' },
    ]);
    directions = d === 'both' ? ['upload', 'download'] : [d as BenchDirection];
  }
  directions ??= ['upload', 'download'];

  let dir = cli.dir !== undefined ? normalizeRemotePath(cli.dir) : undefined;
  if (dir === undefined) {
    const meta = ctx.settings.remoteMeta(remote);
    if (interactive) {
      out.info('A temporary folder is created for the test and removed afterwards. Pick a directory you can write to.');
      dir = await pickRemoteDirectory(ctx, remote, {
        message: 'Where can the temporary test folder go?',
        start: meta.defaultDir ?? '',
      });
    } else {
      dir = meta.defaultDir ?? '';
    }
  }

  out.heading(
    `${icon.test} Benchmark ${remote}  ${c.dim(`${formatBytes(sizeBytes)} · streams ${streams.join(', ')}`)}`,
  );
  out.line(c.dim(`  Temporary folder: ${displayRemotePath(dir)}/${BENCH_DIR_PREFIX}…  (removed when done)`));

  const bar = process.stdout.isTTY
    ? new cliProgress.SingleBar(
        { format: '  {label} {bar} {percentage}% | {speed}', hideCursor: true, clearOnComplete: true, barsize: 24 },
        cliProgress.Presets.shades_classic,
      )
    : undefined;
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.on('SIGINT', onSigint);
  let results: BenchmarkResult[];
  try {
    results = await runBenchmark(ctx.rclone, {
      remote,
      remoteDir: dir,
      sizeBytes,
      streams,
      directions,
      signal: controller.signal,
      onRunStart: (label) => {
        bar?.stop();
        bar?.start(100, 0, { label: label.padEnd(24), speed: '-' });
      },
      onProgress: (s) => bar?.update(Math.round(percent(s)), { speed: formatSpeed(s.speed) }),
      onResult: (r) => {
        bar?.stop();
        const label = `${r.direction === 'upload' ? 'Upload  ' : 'Download'} ${String(r.streams).padStart(2)} stream(s)`;
        if (r.error) out.fail(`${label}: ${r.error}`);
        else out.success(`${label}: ${formatSpeed(r.speed)} in ${formatDuration(r.elapsedMs)}`);
      },
    });
  } finally {
    bar?.stop();
    process.off('SIGINT', onSigint);
  }

  const table = makeTable(['Direction', 'Streams', 'Speed', 'Time', 'Result']);
  const best = Math.max(0, ...results.map((r) => r.speed));
  for (const r of results) {
    table.push([
      r.direction,
      String(r.streams),
      r.error ? '-' : r.speed === best ? c.ok(formatSpeed(r.speed)) : formatSpeed(r.speed),
      formatDuration(r.elapsedMs),
      r.error ? c.err(r.error) : c.ok('ok'),
    ]);
  }
  out.line(table.toString());
  const rec = recommendPreset(results);
  if (rec) {
    out.line(
      `${c.bold('Recommendation:')} ${c.accent(rec.preset)} ${c.dim(`(${rec.streams} stream(s))`)} — ${rec.reason}`,
    );
    out.line(
      c.dim(
        '  Speeds vary with time of day, file sizes and server load. Many small files benefit more from parallel transfers than from streams.',
      ),
    );
    if (interactive && (await askYesNo(`Make "${rec.preset}" your default preset?`, false))) {
      ctx.settings.update((s) => ({
        ...s,
        defaultPreset: rec.preset,
        transferDefaults: { ...s.transferDefaults, preset: rec.preset, streams: undefined, transfers: undefined },
      }));
      out.success(`Default preset set to ${rec.preset}.`);
    }
  } else {
    out.warn('No successful runs, so no recommendation. Check the errors above.');
  }
  return results;
}
