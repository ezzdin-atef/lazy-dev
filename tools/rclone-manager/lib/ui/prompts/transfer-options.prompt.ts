import type { AppContext } from '../../app/context.ts';
import { CUSTOM_PRESET, LOAD_WARNING, allPresets } from '../../config/presets.ts';
import {
  EXISTING_BEHAVIOR_LABELS,
  transferOptionsSchema,
  type ExistingBehavior,
  type Direction,
  type TransferOptions,
} from '../../schemas/transfer.schema.ts';
import { isBwLimit, isRcloneDuration, isRcloneSize } from '#shared/utils/format.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { ask, askNumber, askYesNo, choose, Separator } from '#shared/ui/prompts.ts';

/** Preset picker (step 4). Returns options with streams/transfers from the chosen preset. */
export async function pickPreset(ctx: AppContext, current: TransferOptions): Promise<TransferOptions> {
  out.line(c.dim(`${icon.info} ${LOAD_WARNING}`));
  const presets = allPresets(ctx.settings.get().customPresets);
  const choice = await choose<string>(
    'Transfer preset',
    [
      ...presets.map((p) => ({
        name: `${p.name.padEnd(20)} ${c.dim(`${String(p.streams).padStart(2)} streams · ${String(p.transfers).padStart(2)} files`)}`,
        value: p.name,
        description: p.description,
      })),
      { name: `${CUSTOM_PRESET.padEnd(20)} ${c.dim('choose your own numbers')}`, value: CUSTOM_PRESET },
    ],
    { default: presets.some((p) => p.name === current.preset) ? current.preset : CUSTOM_PRESET },
  );
  if (choice === CUSTOM_PRESET) {
    const streams = await askNumber('Parallel streams per file (1-64):', { default: current.streams, min: 1, max: 64 });
    const transfers = await askNumber('Files transferred at the same time (1-64):', {
      default: current.transfers,
      min: 1,
      max: 64,
    });
    return { ...current, preset: CUSTOM_PRESET, streams, transfers };
  }
  const p = presets.find((x) => x.name === choice)!;
  return {
    ...current,
    preset: p.name,
    streams: p.streams,
    transfers: p.transfers,
    ...(p.checkers ? { checkers: p.checkers } : {}),
  };
}

type Key =
  | 'streams'
  | 'transfers'
  | 'checkers'
  | 'multiThreadCutoff'
  | 'multiThreadChunkSize'
  | 'sftpConcurrency'
  | 'sftpChunkSize'
  | 'nextcloudChunkSize'
  | 'bwlimit'
  | 'retries'
  | 'lowLevelRetries'
  | 'connectTimeout'
  | 'timeout'
  | 'include'
  | 'exclude'
  | 'existing'
  | 'dryRun'
  | 'reset'
  | 'done';

const show = (v: unknown, def = c.dim('default')) =>
  v === undefined || v === '' || (Array.isArray(v) && v.length === 0)
    ? def
    : Array.isArray(v)
      ? v.join(', ')
      : String(v);

/** Advanced settings editor: a menu of every option with its current value. */
export async function editAdvanced(
  ctx: AppContext,
  start: TransferOptions,
  opts: { remoteType: string; direction: Direction },
): Promise<TransferOptions> {
  let o = { ...start };
  const isSftp = opts.remoteType === 'sftp';
  const mtUpload = ctx.features.multiThreadUpload;
  for (;;) {
    const key = await choose<Key>('Advanced transfer settings (pick one to change)', [
      new Separator(c.dim('— Parallelism —')),
      {
        name: `Multi-thread streams      ${show(o.streams)}`,
        value: 'streams',
        description:
          opts.direction === 'upload' && !mtUpload
            ? 'Your rclone is older than 1.64: streams only speed up downloads.'
            : 'Splits each large file into this many parallel streams.',
      },
      {
        name: `Multi-thread cutoff       ${show(o.multiThreadCutoff, c.dim('256Mi'))}`,
        value: 'multiThreadCutoff',
        description: 'Files larger than this use multiple streams.',
      },
      {
        name: `Multi-thread chunk size   ${show(o.multiThreadChunkSize, c.dim('64Mi'))}`,
        value: 'multiThreadChunkSize',
      },
      { name: `Concurrent file transfers ${show(o.transfers)}`, value: 'transfers' },
      {
        name: `Concurrent checkers       ${show(o.checkers)}`,
        value: 'checkers',
        description: 'Files compared at once to decide what to copy.',
      },
      ...(isSftp
        ? [
            {
              name: `SFTP concurrency          ${show(o.sftpConcurrency, c.dim('64'))}`,
              value: 'sftpConcurrency' as Key,
              description: 'Outstanding requests per file over SFTP.',
            },
            {
              name: `SFTP chunk size           ${show(o.sftpChunkSize, c.dim('32Ki'))}`,
              value: 'sftpChunkSize' as Key,
              description: 'Max 255Ki-ish; many servers only accept 32Ki.',
            },
          ]
        : []),
      ...(opts.remoteType === 'webdav' && opts.direction === 'upload'
        ? [
            {
              name: `Nextcloud chunk size      ${show(o.nextcloudChunkSize, c.dim('10Mi'))}`,
              value: 'nextcloudChunkSize' as Key,
              description: 'Large files are sent in pieces of this size. Bigger is faster if the server allows it.',
            },
          ]
        : []),
      new Separator(c.dim('— Network —')),
      { name: `Bandwidth limit           ${show(o.bwlimit, c.dim('unlimited'))}`, value: 'bwlimit' },
      {
        name: `Retry attempts            ${show(o.retries)}`,
        value: 'retries',
        description: 'Whole-transfer retries when some files fail.',
      },
      { name: `Low-level retries         ${show(o.lowLevelRetries)}`, value: 'lowLevelRetries' },
      { name: `Connection timeout        ${show(o.connectTimeout, c.dim('1m'))}`, value: 'connectTimeout' },
      { name: `Transfer (idle) timeout   ${show(o.timeout, c.dim('5m'))}`, value: 'timeout' },
      new Separator(c.dim('— Files —')),
      { name: `Include patterns          ${show(o.include, c.dim('everything'))}`, value: 'include' },
      { name: `Exclude patterns          ${show(o.exclude, c.dim('nothing'))}`, value: 'exclude' },
      { name: `Existing files            ${EXISTING_BEHAVIOR_LABELS[o.existing]}`, value: 'existing' },
      {
        name: `Dry run                   ${o.dryRun ? c.warn('ON — nothing will be copied') : 'off'}`,
        value: 'dryRun',
      },
      new Separator(),
      { name: `${icon.refresh} Reset advanced settings`, value: 'reset' },
      { name: c.ok(`${icon.check} Done`), value: 'done' },
    ]);
    const sizeOpt = async (msg: string, cur?: string) => {
      const v = await ask(`${msg} (empty for default):`, {
        default: cur ?? '',
        validate: (x) => (!x.trim() || isRcloneSize(x) ? true : 'Use a size like 64M, 256Mi, 1G'),
      });
      return v || undefined;
    };
    const durOpt = async (msg: string, cur?: string) => {
      const v = await ask(`${msg} (empty for default):`, {
        default: cur ?? '',
        validate: (x) => (!x.trim() || isRcloneDuration(x) ? true : 'Use a duration like 10s, 1m30s, 5m'),
      });
      return v || undefined;
    };
    const patterns = async (msg: string, cur: string[]) => {
      const v = await ask(`${msg} — comma separated, e.g. *.log, node_modules/** (empty for none):`, {
        default: cur.join(', '),
      });
      return v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
    };
    switch (key) {
      case 'done':
        return transferOptionsSchema.parse(o);
      case 'reset':
        o = transferOptionsSchema.parse({ preset: o.preset, streams: o.streams, transfers: o.transfers });
        break;
      case 'streams':
        o.streams = await askNumber('Streams per file (1-64):', { default: o.streams, min: 1, max: 64 });
        o.preset = CUSTOM_PRESET;
        break;
      case 'transfers':
        o.transfers = await askNumber('Files at the same time (1-64):', { default: o.transfers, min: 1, max: 64 });
        o.preset = CUSTOM_PRESET;
        break;
      case 'checkers':
        o.checkers = await askNumber('Checkers (1-128):', { default: o.checkers, min: 1, max: 128 });
        break;
      case 'multiThreadCutoff':
        o.multiThreadCutoff = await sizeOpt('Multi-thread cutoff', o.multiThreadCutoff);
        break;
      case 'multiThreadChunkSize':
        o.multiThreadChunkSize = await sizeOpt('Multi-thread chunk size', o.multiThreadChunkSize);
        break;
      case 'sftpConcurrency': {
        const v = await ask('SFTP concurrency (empty for default 64):', {
          default: o.sftpConcurrency ? String(o.sftpConcurrency) : '',
          validate: (x) => (!x.trim() || /^\d+$/.test(x.trim()) ? true : 'Enter a whole number'),
        });
        o.sftpConcurrency = v ? Number(v) : undefined;
        break;
      }
      case 'sftpChunkSize':
        o.sftpChunkSize = await sizeOpt('SFTP chunk size', o.sftpChunkSize);
        break;
      case 'nextcloudChunkSize':
        o.nextcloudChunkSize = await sizeOpt('Nextcloud chunk size, e.g. 50Mi', o.nextcloudChunkSize);
        break;
      case 'bwlimit': {
        const v = await ask('Bandwidth limit, e.g. 10M (=10 MiB/s), off, or "08:00,512k 19:00,off":', {
          default: o.bwlimit ?? '',
          validate: (x) => (isBwLimit(x) ? true : 'Not a valid rclone --bwlimit value'),
        });
        o.bwlimit = v && v !== 'off' ? v : undefined;
        break;
      }
      case 'retries':
        o.retries = await askNumber('Retry attempts (0-100):', { default: o.retries, min: 0, max: 100 });
        break;
      case 'lowLevelRetries':
        o.lowLevelRetries = await askNumber('Low-level retries (0-1000):', {
          default: o.lowLevelRetries,
          min: 0,
          max: 1000,
        });
        break;
      case 'connectTimeout':
        o.connectTimeout = await durOpt('Connection timeout', o.connectTimeout);
        break;
      case 'timeout':
        o.timeout = await durOpt('Idle transfer timeout', o.timeout);
        break;
      case 'include':
        o.include = await patterns('Include only', o.include);
        break;
      case 'exclude':
        o.exclude = await patterns('Exclude', o.exclude);
        break;
      case 'existing':
        o.existing = await choose<ExistingBehavior>(
          'When a file already exists at the destination',
          (Object.keys(EXISTING_BEHAVIOR_LABELS) as ExistingBehavior[]).map((k) => ({
            name: EXISTING_BEHAVIOR_LABELS[k],
            value: k,
          })),
          { default: o.existing },
        );
        break;
      case 'dryRun':
        o.dryRun = await askYesNo('Dry run (show what would be copied without copying)?', !o.dryRun);
        break;
    }
  }
}
