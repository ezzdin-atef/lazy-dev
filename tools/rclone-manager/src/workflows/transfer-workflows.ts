import path from 'node:path';
import type { AppContext } from '../app/context.js';
import { CUSTOM_PRESET, findPreset } from '../config/presets.js';
import {
  existingBehaviorSchema,
  transferOptionsSchema,
  type Direction,
  type TransferEntry,
  type TransferOptions,
  type TransferSpec,
} from '../schemas/transfer.schema.js';
import { statLocal } from '../services/filesystem.service.js';
import type { TransferResult } from '../services/transfer.service.js';
import { AppError } from '../utils/errors.js';
import {
  cleanLocalPath,
  displayRemotePath,
  hasTrailingSeparator,
  normalizeRemotePath,
  remoteBasename,
  remoteParent,
} from '../utils/paths.js';
import { pickLocalDirectory, pickLocalSource } from '../ui/browsers/local-browser.js';
import { pickRemoteDirectory, pickRemoteSources } from '../ui/browsers/remote-browser.js';
import { withSpinner } from '../ui/components/spinner.js';
import { c, icon, out } from '../ui/components/theme.js';
import { askYesNo, isInteractive } from '../ui/prompts/common.js';
import { pickRemote } from '../ui/prompts/remote-picker.js';
import { editAdvanced, pickPreset } from '../ui/prompts/transfer-options.prompt.js';
import { reviewAndRun } from './run-transfer.js';

/** Options accepted by `upload` and `download` on the command line. All optional: missing ones are prompted for. */
export interface TransferCliOptions {
  remote?: string;
  source?: string[];
  destination?: string;
  preset?: string;
  streams?: number;
  transfers?: number;
  checkers?: number;
  bwlimit?: string;
  include?: string[];
  exclude?: string[];
  existing?: string;
  retries?: number;
  dryRun?: boolean;
  yes?: boolean;
}

function missing(what: string, flag: string): AppError {
  return new AppError('NOT_INTERACTIVE', `Missing ${what}`, {
    hint: `Pass ${flag}, or run in an interactive terminal to be asked.`,
  });
}

/** Merge CLI flags over remembered defaults and validate. */
export function optionsFromCli(
  ctx: AppContext,
  cli: TransferCliOptions,
): { options: TransferOptions; explicit: boolean } {
  const base = ctx.settings.defaultTransferOptions();
  let o: TransferOptions = { ...base };
  let explicit = false;
  if (cli.preset) {
    const p = findPreset(cli.preset, ctx.settings.get().customPresets);
    if (!p)
      throw new AppError('INVALID_INPUT', `Unknown preset "${cli.preset}"`, {
        hint: 'Run `rclone-manager presets` to list presets.',
      });
    o = {
      ...o,
      preset: p.name,
      streams: p.streams,
      transfers: p.transfers,
      ...(p.checkers ? { checkers: p.checkers } : {}),
    };
    explicit = true;
  }
  if (cli.streams !== undefined) {
    o.streams = cli.streams;
    explicit = true;
  }
  if (cli.transfers !== undefined) {
    o.transfers = cli.transfers;
    explicit = true;
  }
  if (cli.streams !== undefined || cli.transfers !== undefined) {
    const p = findPreset(o.preset, ctx.settings.get().customPresets);
    if (!p || p.streams !== o.streams || p.transfers !== o.transfers) o.preset = CUSTOM_PRESET;
  }
  if (cli.checkers !== undefined) o.checkers = cli.checkers;
  if (cli.bwlimit !== undefined) o.bwlimit = cli.bwlimit;
  if (cli.include?.length) o.include = cli.include;
  if (cli.exclude?.length) o.exclude = cli.exclude;
  if (cli.existing !== undefined) o.existing = existingBehaviorSchema.parse(cli.existing);
  if (cli.retries !== undefined) o.retries = cli.retries;
  if (cli.dryRun) o.dryRun = true;
  const parsed = transferOptionsSchema.safeParse(o);
  if (!parsed.success) {
    throw new AppError('INVALID_INPUT', 'Invalid transfer option', {
      detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    });
  }
  return { options: parsed.data, explicit };
}

async function resolveRemote(ctx: AppContext, name: string | undefined): Promise<string> {
  if (name) {
    await ctx.remotes.get(name); // throws a helpful error listing remotes
    return name;
  }
  if (!isInteractive()) {
    const def = ctx.settings.get().defaultRemote;
    if (def) return def;
    throw missing('remote', '--remote "<name>"');
  }
  return pickRemote(ctx, { allowCreate: true });
}

/** Local sources from --source flags. Trailing slash on a folder = its contents (rsync style). */
export function localSelectionFromArgs(sources: string[]): { base: string; entries: TransferEntry[] } {
  const items = sources.map((raw) => {
    const p = cleanLocalPath(raw);
    const st = statLocal(p);
    if (!st)
      throw new AppError('LOCAL_NOT_FOUND', `Local path not found: ${p}`, { hint: 'Check the path and quoting.' });
    return { raw, p, isDir: st.isDirectory() };
  });
  if (items.length === 1) {
    const it = items[0]!;
    if (it.isDir && (hasTrailingSeparator(it.raw) || path.dirname(it.p) === it.p)) return { base: it.p, entries: [] };
    return { base: path.dirname(it.p), entries: [{ name: path.basename(it.p), isDir: it.isDir }] };
  }
  const base = path.dirname(items[0]!.p);
  if (items.some((i) => path.dirname(i.p).toLowerCase() !== base.toLowerCase())) {
    throw new AppError('INVALID_INPUT', 'Multiple --source paths must be in the same folder', {
      hint: 'Run one transfer per folder, or select the parent folder with include patterns.',
    });
  }
  return { base, entries: items.map((i) => ({ name: path.basename(i.p), isDir: i.isDir })) };
}

/** Remote sources from --source flags (download). */
export async function remoteSelectionFromArgs(
  ctx: AppContext,
  remote: string,
  sources: string[],
): Promise<{ base: string; entries: TransferEntry[] }> {
  const items = await withSpinner('Checking remote paths', () =>
    Promise.all(
      sources.map(async (raw) => {
        const p = normalizeRemotePath(raw);
        const st = await ctx.rfs.stat(remote, p);
        if (!st) throw new AppError('REMOTE_NOT_FOUND', `Not found on ${remote}: ${displayRemotePath(p)}`);
        return { raw, p, isDir: st.isDir };
      }),
    ),
  );
  if (items.length === 1) {
    const it = items[0]!;
    if (it.isDir && (/\/$/.test(it.raw.trim()) || remoteParent(it.p) === null)) return { base: it.p, entries: [] };
    return { base: remoteParent(it.p) ?? '', entries: [{ name: remoteBasename(it.p), isDir: it.isDir }] };
  }
  const base = remoteParent(items[0]!.p) ?? '';
  if (items.some((i) => (remoteParent(i.p) ?? '') !== base)) {
    throw new AppError('INVALID_INPUT', 'Multiple --source paths must be in the same remote directory');
  }
  return { base, entries: items.map((i) => ({ name: remoteBasename(i.p), isDir: i.isDir })) };
}

/** Step 4: when nothing was given on the command line, offer the preset and advanced settings. */
async function configure(
  ctx: AppContext,
  options: TransferOptions,
  remote: string,
  direction: Direction,
): Promise<TransferOptions> {
  const type = (await ctx.remotes.get(remote)).type;
  let o = await pickPreset(ctx, options);
  if (await askYesNo('Adjust advanced settings (bandwidth, filters, existing files, dry run…)?', false)) {
    o = await editAdvanced(ctx, o, { remoteType: type, direction });
  }
  return o;
}

export async function uploadWorkflow(ctx: AppContext, cli: TransferCliOptions = {}): Promise<TransferResult | null> {
  out.heading(`${icon.upload} Upload`);
  const remote = await resolveRemote(ctx, cli.remote);

  let selection;
  if (cli.source?.length) selection = localSelectionFromArgs(cli.source);
  else if (isInteractive()) selection = await pickLocalSource(ctx, `${remote}:<destination>`);
  else throw missing('source', '--source <path>');

  let destination: string;
  if (cli.destination !== undefined) destination = normalizeRemotePath(cli.destination);
  else if (isInteractive())
    destination = await pickRemoteDirectory(ctx, remote, { message: `Upload to which directory on ${remote}?` });
  else {
    const def = ctx.settings.remoteMeta(remote).defaultDir;
    if (def === undefined) throw missing('destination', '--destination <remote path>');
    destination = def;
  }

  const { options: base, explicit } = optionsFromCli(ctx, cli);
  const options = !explicit && !cli.yes && isInteractive() ? await configure(ctx, base, remote, 'upload') : base;

  const spec: TransferSpec = {
    direction: 'upload',
    remote,
    sourceBase: selection.base,
    entries: selection.entries,
    destination,
    options,
  };
  return reviewAndRun(ctx, spec, { yes: cli.yes });
}

export async function downloadWorkflow(ctx: AppContext, cli: TransferCliOptions = {}): Promise<TransferResult | null> {
  out.heading(`${icon.download} Download`);
  const remote = await resolveRemote(ctx, cli.remote);

  let selection;
  if (cli.source?.length) selection = await remoteSelectionFromArgs(ctx, remote, cli.source);
  else if (isInteractive()) selection = await pickRemoteSources(ctx, remote);
  else throw missing('source', '--source <remote path>');

  let destination: string;
  if (cli.destination !== undefined) destination = cleanLocalPath(cli.destination);
  else if (isInteractive()) destination = await pickLocalDirectory(ctx);
  else destination = ctx.settings.get().defaultLocalDir ?? process.cwd();

  const { options: base, explicit } = optionsFromCli(ctx, cli);
  const options = !explicit && !cli.yes && isInteractive() ? await configure(ctx, base, remote, 'download') : base;

  const spec: TransferSpec = {
    direction: 'download',
    remote,
    sourceBase: selection.base,
    entries: selection.entries,
    destination,
    options,
  };
  return reviewAndRun(ctx, spec, { yes: cli.yes });
}

/** Upload straight into a known remote directory (from the remote browser). */
export async function uploadInto(ctx: AppContext, remote: string, destination: string): Promise<void> {
  const selection = await pickLocalSource(ctx, `${remote}:${displayRemotePath(destination)}`);
  const options = await configure(ctx, ctx.settings.defaultTransferOptions(), remote, 'upload');
  await reviewAndRun(ctx, {
    direction: 'upload',
    remote,
    sourceBase: selection.base,
    entries: selection.entries,
    destination,
    options,
  });
}

/** Download known remote items (from the remote browser). */
export async function downloadItems(
  ctx: AppContext,
  remote: string,
  base: string,
  entries: TransferEntry[],
): Promise<void> {
  const destination = await pickLocalDirectory(ctx);
  const options = await configure(ctx, ctx.settings.defaultTransferOptions(), remote, 'download');
  out.line(c.dim(`Downloading ${entries.map((e) => e.name).join(', ') || 'directory contents'}`));
  await reviewAndRun(ctx, { direction: 'download', remote, sourceBase: base, entries, destination, options });
}
