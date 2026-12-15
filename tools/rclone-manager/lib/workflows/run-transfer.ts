import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../app/context.ts';
import type { HistoryEntry } from '../schemas/history.schema.ts';
import { EXISTING_BEHAVIOR_LABELS, type TransferSpec } from '../schemas/transfer.schema.ts';
import { freeSpace } from '../services/filesystem.service.ts';
import { HistoryService } from '../services/history.service.ts';
import {
  buildTransferCommand,
  runTransfer,
  type BuiltTransfer,
  type TransferResult,
} from '../services/transfer.service.ts';
import { AppError } from '#shared/errors.ts';
import { formatBytes, formatDuration, formatSpeed, pluralize } from '#shared/utils/format.ts';
import { logger } from '../utils/logger.ts';
import { displayRemotePath, joinRemote, remoteSpec } from '../utils/paths.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { keyValueTable } from '#shared/ui/table.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { TransferDashboard } from '../ui/dashboard/transfer-dashboard.ts';
import { ask, askYesNo, choose, isInteractive } from '#shared/ui/prompts.ts';
import { editAdvanced, pickPreset } from '../ui/prompts/transfer-options.prompt.ts';

export function describeSource(spec: TransferSpec): string {
  const base =
    spec.direction === 'upload' ? spec.sourceBase : remoteSpec(spec.remote, displayRemotePath(spec.sourceBase));
  if (spec.entries.length === 0)
    return `${base}${spec.direction === 'upload' ? path.sep : '/'}* ${c.dim('(contents)')}`;
  if (spec.entries.length === 1) {
    const e = spec.entries[0]!;
    return spec.direction === 'upload'
      ? path.join(spec.sourceBase, e.name) + (e.isDir ? path.sep : '')
      : remoteSpec(spec.remote, joinRemote(spec.sourceBase, e.name)) + (e.isDir ? '/' : '');
  }
  return `${pluralize(spec.entries.length, 'item')} in ${base}`;
}

/** Plain (uncoloured) source/destination strings for history and the dashboard. */
export function plainEnds(spec: TransferSpec, built: BuiltTransfer): { source: string; destination: string } {
  const src =
    spec.entries.length > 1 ? `${built.source} [${spec.entries.map((e) => e.name).join(', ')}]` : built.source;
  return { source: src, destination: built.destination };
}

export interface RunOptions {
  /** Skip the review screen. */
  yes?: boolean;
  profile?: string;
  /** Called when the user chooses "Save as profile" on the review screen. */
  allowSaveProfile?: boolean;
}

async function remoteType(ctx: AppContext, remote: string): Promise<string> {
  return (await ctx.remotes.get(remote)).type;
}

/** Steps 4-5 and the dashboard: configure (optional), review, run, record history. Loops on Edit/Retry. */
export async function reviewAndRun(
  ctx: AppContext,
  initial: TransferSpec,
  opts: RunOptions = {},
): Promise<TransferResult | null> {
  let spec = structuredClone(initial);
  const type = await remoteType(ctx, spec.remote);
  let skipReview = Boolean(opts.yes) || (!ctx.settings.get().confirmBeforeTransfer && Boolean(opts.profile));
  if (!isInteractive()) skipReview = true;

  for (;;) {
    const built = buildTransferCommand(spec, { features: ctx.features, remoteType: type });
    const measured = await withSpinner('Counting files to transfer', () =>
      ctx.rfs.size(built.source, built.filterArgs),
    ).catch((err: unknown) => {
      if (err instanceof AppError && (err.code === 'REMOTE_NOT_FOUND' || err.code === 'LOCAL_NOT_FOUND')) throw err;
      logger.warn('size pre-scan failed', err);
      out.warn('Could not measure the source in advance; progress will show as files are discovered.');
      return { count: 0, bytes: 0 };
    });

    if (spec.direction === 'download') {
      const free = freeSpace(spec.destination);
      if (free !== null && measured.bytes > free) {
        out.warn(
          `Only ${formatBytes(free)} free at ${spec.destination}, but ${formatBytes(measured.bytes)} is needed.`,
        );
        if (skipReview || !(await askYesNo('Continue anyway?', false)))
          throw new AppError('DISK_FULL', 'Not enough disk space for this download');
      }
    }

    if (!skipReview) {
      printSummary(ctx, spec, built, measured);
      const action = await choose<string>('Ready?', [
        { name: c.ok(`${icon.profile} Start transfer`), value: 'start' },
        { name: `${icon.preset} Change preset`, value: 'preset' },
        { name: `${icon.settings}Advanced settings`, value: 'advanced' },
        ...(opts.allowSaveProfile !== false
          ? [{ name: `${icon.pencil}Save as profile (and start)`, value: 'save' }]
          : []),
        { name: c.dim(`${icon.back} Cancel`), value: 'cancel' },
      ]);
      if (action === 'cancel') {
        out.info('Transfer cancelled. Nothing was copied.');
        return null;
      }
      if (action === 'preset') {
        spec = { ...spec, options: await pickPreset(ctx, spec.options) };
        continue;
      }
      if (action === 'advanced') {
        spec = {
          ...spec,
          options: await editAdvanced(ctx, spec.options, { remoteType: type, direction: spec.direction }),
        };
        continue;
      }
      if (action === 'save') {
        opts = { ...opts, profile: await saveProfile(ctx, spec) };
      }
    } else {
      for (const w of built.warnings) out.warn(w);
    }

    if (spec.direction === 'download') fs.mkdirSync(spec.destination, { recursive: true });
    ctx.settings.rememberTransferOptions(spec.options);
    const result = await execute(ctx, spec, built, measured, opts.profile);

    if (result.status === 'success' && isInteractive() && !opts.yes && !opts.profile && !spec.options.dryRun) {
      const offer = opts.allowSaveProfile !== false && !ctx.profiles.hasSpec(spec);
      if (offer && (await askYesNo('Save this transfer to run it again from the main menu?', false)))
        await saveProfile(ctx, spec);
    }
    if (result.status === 'success' || result.status === 'cancelled' || !isInteractive()) return result;
    const again = await choose<string>('The transfer did not complete. What now?', [
      { name: `${icon.refresh} Retry (files already copied are skipped)`, value: 'retry' },
      { name: `${icon.settings}Change settings and retry`, value: 'edit' },
      { name: c.dim(`${icon.back} Back to menu`), value: 'back' },
    ]);
    if (again === 'back') return result;
    if (again === 'edit') {
      spec = {
        ...spec,
        options: await editAdvanced(ctx, spec.options, { remoteType: type, direction: spec.direction }),
      };
      skipReview = false;
    } else {
      skipReview = true;
    }
  }
}

async function saveProfile(ctx: AppContext, spec: TransferSpec): Promise<string> {
  const name = await ask('Name (e.g. "Deploy production"):', {
    required: true,
    validate: (v) => (ctx.profiles.nameTaken(v) ? 'A saved transfer with this name exists' : true),
  });
  ctx.profiles.create(name, spec);
  out.success(`Saved "${name}". It is now at the top of the main menu.`);
  return name;
}

function printSummary(
  ctx: AppContext,
  spec: TransferSpec,
  built: BuiltTransfer,
  measured: { count: number; bytes: number },
): void {
  const o = spec.options;
  const dest =
    spec.direction === 'upload' ? remoteSpec(spec.remote, displayRemotePath(spec.destination)) : spec.destination;
  out.heading(`${spec.direction === 'upload' ? icon.upload : icon.download} Review ${spec.direction}`);
  const rows: Array<[string, string]> = [
    ['Remote server', spec.remote],
    [spec.direction === 'upload' ? 'Local source' : 'Remote source', describeSource(spec)],
    [spec.direction === 'upload' ? 'Remote destination' : 'Local destination', dest],
    ['Files', measured.count ? String(measured.count) : c.dim('unknown')],
    ['Total size', measured.count ? formatBytes(measured.bytes) : c.dim('unknown')],
    ['Preset', o.preset],
    ['Parallel streams', String(o.streams)],
    ['Concurrent transfers', String(o.transfers)],
    ['Existing files', EXISTING_BEHAVIOR_LABELS[o.existing]],
  ];
  if (o.include.length) rows.push(['Include', o.include.join(', ')]);
  if (o.exclude.length) rows.push(['Exclude', o.exclude.join(', ')]);
  if (o.bwlimit) rows.push(['Bandwidth limit', o.bwlimit]);
  if (o.dryRun) rows.push(['Dry run', c.warn('yes — nothing will be copied')]);
  out.line(keyValueTable(rows));
  out.line(c.dim('Mode: copy (never deletes anything at the destination).'));
  for (const w of built.warnings) out.warn(w);
  if (ctx.settings.get().logLevel === 'debug') out.line(c.dim(`rclone ${built.args.join(' ')}`));
}

/** Run with the live dashboard, handle Ctrl+C safely, record history and print the outcome. */
async function execute(
  ctx: AppContext,
  spec: TransferSpec,
  built: BuiltTransfer,
  measured: { count: number; bytes: number },
  profile?: string,
): Promise<TransferResult> {
  const ends = plainEnds(spec, built);
  const dashboard = new TransferDashboard({
    title: spec.direction === 'upload' ? `${icon.profile} Upload Manager` : `${icon.download} Download Manager`,
    remote: spec.remote,
    source: ends.source,
    destination: ends.destination,
    preset: spec.options.preset,
    streams: spec.options.streams,
    transfers: spec.options.transfers,
    dryRun: spec.options.dryRun,
  });
  const controller = new AbortController();
  let interrupts = 0;
  const onSigint = () => {
    interrupts++;
    dashboard.cancelRequested = true;
    // rclone receives the same Ctrl+C from the terminal and stops cleanly; make sure it does.
    setTimeout(() => controller.abort(), interrupts > 1 ? 0 : 2500);
  };
  process.on('SIGINT', onSigint);
  const startedAt = new Date();
  logger.info(`transfer start: rclone ${built.args.join(' ')}`);
  dashboard.start();
  let result: TransferResult;
  try {
    result = await runTransfer(ctx.rclone, built, {
      expected: { bytes: measured.bytes, files: measured.count },
      signal: controller.signal,
      onUpdate: (s) => dashboard.update(s),
    });
  } finally {
    dashboard.stop();
    process.off('SIGINT', onSigint);
  }
  if (interrupts > 0 && result.status !== 'success') result.status = 'cancelled';

  const s = result.state;
  const entry: HistoryEntry = {
    id: HistoryService.newId(),
    direction: spec.direction,
    remote: spec.remote,
    source: ends.source,
    destination: ends.destination,
    startedAt: startedAt.toISOString(),
    endedAt: new Date().toISOString(),
    durationMs: result.durationMs,
    bytes: s.bytes,
    files: s.transfersDone,
    avgSpeed: result.durationMs > 0 ? s.bytes / (result.durationMs / 1000) : 0,
    status: result.status,
    spec,
    ...(profile ? { profile } : {}),
    ...(result.error ? { error: `${result.error.title}: ${result.error.detail}`.slice(0, 1000) } : {}),
  };
  if (!spec.options.dryRun) ctx.history.add(entry);
  logger.info(
    `transfer ${entry.id} ${result.status} bytes=${s.bytes} files=${s.transfersDone} exit=${result.exitCode}`,
  );

  if (spec.direction === 'upload') {
    const recent = spec.entries.length === 1 ? path.join(spec.sourceBase, spec.entries[0]!.name) : spec.sourceBase;
    ctx.settings.addRecentSource(recent);
    ctx.settings.addRecentRemotePath(spec.remote, spec.destination);
  } else {
    ctx.settings.addRecentLocalDestination(spec.destination);
    ctx.settings.addRecentRemotePath(spec.remote, spec.sourceBase);
  }

  out.line();
  const stats = `${formatBytes(s.bytes)} · ${pluralize(s.transfersDone, 'file')} · ${formatDuration(result.durationMs)} · avg ${formatSpeed(entry.avgSpeed)}`;
  switch (result.status) {
    case 'success':
      out.success(`${spec.options.dryRun ? 'Dry run finished' : 'Transfer complete'}  ${c.dim(stats)}`);
      if (s.transfersDone === 0 && s.checks > 0 && !spec.options.dryRun) out.info('Everything was already up to date.');
      break;
    case 'cancelled':
      out.warn(`Transfer cancelled  ${c.dim(stats)}`);
      out.line(c.dim('  Files that finished are complete. Partially sent files are re-sent from the start next time;'));
      out.line(c.dim('  rclone does not resume single files mid-way.'));
      break;
    default:
      out.fail(`Transfer ${result.status === 'partial' ? 'partly failed' : 'failed'}  ${c.dim(stats)}`);
      if (result.error) {
        out.line(`  ${c.err(result.error.title)}`);
        if (result.error.detail) out.line(`  ${c.dim(result.error.detail)}`);
        out.line(`  ${c.warn('→')} ${result.error.hint}`);
      }
      if (s.failedFiles.length) {
        out.line(
          c.dim(
            `  Failed: ${s.failedFiles.slice(0, 5).join(', ')}${s.failedFiles.length > 5 ? ` and ${s.failedFiles.length - 5} more` : ''}`,
          ),
        );
      }
  }
  if (!spec.options.dryRun) out.line(c.dim(`  History id: ${entry.id}`));
  return result;
}
