import path from 'node:path';
import type { TransferSpec } from '../schemas/transfer.schema.ts';
import type { TransferStatus } from '../schemas/history.schema.ts';
import { classifyRcloneError, type ClassifiedError } from '../utils/rclone-errors.ts';
import { joinRemote, remoteSpec } from '../utils/paths.ts';
import type { RcloneFeatures, RcloneService } from './rclone.service.ts';

// ---------------------------------------------------------------------------------------------
// Command generation (pure, unit tested)
// ---------------------------------------------------------------------------------------------

export interface BuildContext {
  /** Detected rclone features. When flags are unknown (empty set) every flag is assumed supported. */
  features: Pick<RcloneFeatures, 'flags' | 'multiThreadUpload' | 'jsonLog'>;
  /** Backend type of the remote (sftp, s3, ...). Flags meant for another backend are skipped. */
  remoteType: string;
}

export interface BuiltTransfer {
  /** Full rclone argument list. Contains paths and options only — never credentials. */
  args: string[];
  source: string;
  destination: string;
  /** Filter flags alone, reused to measure the source with `rclone size`. */
  filterArgs: string[];
  warnings: string[];
}

/** Escape rclone filter glob characters in a literal file name. */
export function escapeGlob(name: string): string {
  return name.replace(/[\\*?[\]{}]/g, (c) => `\\${c}`);
}

/** Build --filter rules: user excludes first, then the selected entries (+ user includes), then exclude the rest. */
export function buildFilterRules(spec: Pick<TransferSpec, 'entries' | 'options'>, multiEntry: boolean): string[] {
  const { include, exclude } = spec.options;
  const rules: string[] = exclude.map((p) => `- ${p}`);
  if (multiEntry) {
    for (const entry of spec.entries) {
      const base = `/${escapeGlob(entry.name)}`;
      if (!entry.isDir) {
        // An explicitly selected file is always included.
        rules.push(`+ ${base}`);
      } else if (include.length === 0) {
        rules.push(`+ ${base}/**`);
      } else {
        for (const inc of include) {
          if (inc.startsWith('/')) rules.push(`+ ${base}${inc}`);
          else rules.push(`+ ${base}/${inc}`, `+ ${base}/**/${inc}`);
        }
      }
    }
    rules.push('- **');
  } else if (include.length > 0) {
    for (const inc of include) rules.push(`+ ${inc}`);
    rules.push('- **');
  }
  return rules;
}

export function buildTransferCommand(spec: TransferSpec, ctx: BuildContext): BuiltTransfer {
  const warnings: string[] = [];
  const o = spec.options;
  const flags = ctx.features.flags;
  const supported = (flag: string) => flags.size === 0 || flags.has(flag);
  const upload = spec.direction === 'upload';

  const srcAt = (name?: string) =>
    upload
      ? name
        ? path.join(spec.sourceBase, name)
        : spec.sourceBase
      : remoteSpec(spec.remote, name ? joinRemote(spec.sourceBase, name) : spec.sourceBase);
  const dstAt = (name?: string) =>
    upload
      ? remoteSpec(spec.remote, name ? joinRemote(spec.destination, name) : spec.destination)
      : name
        ? path.join(spec.destination, name)
        : spec.destination;

  let source: string;
  let destination: string;
  const multiEntry = spec.entries.length > 1;
  const single = spec.entries.length === 1 ? spec.entries[0] : undefined;
  if (single) {
    source = srcAt(single.name);
    // A single file is copied *into* the destination directory; a folder keeps its name.
    destination = single.isDir ? dstAt(single.name) : dstAt();
  } else {
    source = srcAt();
    destination = dstAt();
  }

  const filterArgs: string[] = [];
  for (const rule of buildFilterRules(spec, multiEntry)) filterArgs.push('--filter', rule);

  // Always a non-destructive copy: never sync, move or delete.
  const args: string[] = ['copy', source, destination];

  const add = (flag: string, value?: string | number) => {
    if (!supported(flag)) {
      warnings.push(`Your rclone does not support --${flag}; it was skipped.`);
      return;
    }
    args.push(`--${flag}`);
    if (value !== undefined) args.push(String(value));
  };

  add('transfers', o.transfers);
  add('checkers', o.checkers);

  const isSftp = ctx.remoteType === 'sftp';
  if (o.streams > 1 && upload && !ctx.features.multiThreadUpload) {
    warnings.push('Multi-stream uploads need rclone 1.64 or newer; streams only apply to downloads with this version.');
  }
  add('multi-thread-streams', o.streams);
  if (o.multiThreadCutoff) add('multi-thread-cutoff', o.multiThreadCutoff);
  if (o.multiThreadChunkSize) add('multi-thread-chunk-size', o.multiThreadChunkSize);
  if (isSftp) {
    if (o.sftpConcurrency !== undefined) add('sftp-concurrency', o.sftpConcurrency);
    if (o.sftpChunkSize) add('sftp-chunk-size', o.sftpChunkSize);
  } else if (o.sftpConcurrency !== undefined || o.sftpChunkSize) {
    warnings.push(`SFTP options were ignored because "${spec.remote}" is a ${ctx.remoteType} remote.`);
  }
  if (ctx.remoteType === 'webdav') {
    if (o.nextcloudChunkSize) add('webdav-nextcloud-chunk-size', o.nextcloudChunkSize);
    if (upload && o.streams > 1)
      warnings.push('WebDAV uploads use one stream per file. To go faster, raise the number of concurrent transfers.');
  }
  if (o.bwlimit && o.bwlimit !== 'off') add('bwlimit', o.bwlimit);
  add('retries', o.retries);
  add('low-level-retries', o.lowLevelRetries);
  if (o.connectTimeout) add('contimeout', o.connectTimeout);
  if (o.timeout) add('timeout', o.timeout);

  switch (o.existing) {
    case 'skip':
      add('ignore-existing');
      break;
    case 'update':
      add('update');
      break;
    case 'always':
      add('ignore-times');
      break;
    case 'different':
      break;
  }
  if (o.dryRun) add('dry-run');

  args.push(...filterArgs);

  if (ctx.features.jsonLog || flags.size === 0) {
    args.push('--use-json-log', '--log-level', 'INFO', '--stats', '500ms', '--stats-log-level', 'NOTICE');
  } else {
    args.push('-v', '--stats', '1s', '--stats-one-line');
  }
  return { args, source, destination, filterArgs, warnings };
}

// ---------------------------------------------------------------------------------------------
// Progress parsing (pure, unit tested)
// ---------------------------------------------------------------------------------------------

export interface ActiveFile {
  name: string;
  percentage: number;
  bytes: number;
  size: number;
  speed: number;
}

export interface TransferState {
  startedAt: number;
  bytes: number;
  totalBytes: number;
  speed: number;
  avgSpeed: number;
  etaSeconds: number | null;
  elapsedMs: number;
  transfersDone: number;
  totalTransfers: number;
  checks: number;
  errors: number;
  retries: number;
  active: ActiveFile[];
  completedFiles: string[];
  failedFiles: string[];
  lastError: string | undefined;
  errorLines: string[];
  /** Known from a pre-scan (rclone size); used when rclone has not listed everything yet. */
  expectedBytes: number;
  expectedFiles: number;
  /** Time of the previous stats sample, for speed calculation. */
  sampleAt: number;
}

export function initialState(expected: { bytes: number; files: number }, now = Date.now()): TransferState {
  return {
    startedAt: now,
    bytes: 0,
    totalBytes: 0,
    speed: 0,
    avgSpeed: 0,
    etaSeconds: null,
    elapsedMs: 0,
    transfersDone: 0,
    totalTransfers: 0,
    checks: 0,
    errors: 0,
    retries: 0,
    active: [],
    completedFiles: [],
    failedFiles: [],
    lastError: undefined,
    errorLines: [],
    expectedBytes: expected.bytes,
    expectedFiles: expected.files,
    sampleAt: now,
  };
}

interface RcloneStats {
  bytes?: number;
  totalBytes?: number;
  speed?: number;
  eta?: number | null;
  elapsedTime?: number;
  transfers?: number;
  totalTransfers?: number;
  checks?: number;
  errors?: number;
  transferring?: Array<{ name: string; percentage?: number; bytes?: number; size?: number; speed?: number }>;
}

const SPEED_SMOOTHING = 0.35;

/** Apply one rclone log line (JSON log or text stats) to the state. Returns true when something changed. */
export function applyLogLine(state: TransferState, line: string, now = Date.now()): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  state.elapsedMs = now - state.startedAt;

  if (trimmed.startsWith('{')) {
    let j: { level?: string; msg?: string; object?: string; stats?: RcloneStats };
    try {
      j = JSON.parse(trimmed) as typeof j;
    } catch {
      return false;
    }
    if (j.stats) {
      applyStats(state, j.stats, now);
      return true;
    }
    const msg = j.msg ?? '';
    if (/^Attempt \d+\/\d+ failed/i.test(msg)) {
      state.retries++;
      return true;
    }
    if (/^(Multi-thread )?Copied/i.test(msg) && j.object) {
      if (!state.completedFiles.includes(j.object)) state.completedFiles.push(j.object);
      state.failedFiles = state.failedFiles.filter((f) => f !== j.object);
      return true;
    }
    if (j.level && /error|critical|fatal/i.test(j.level)) {
      const text = j.object ? `${j.object}: ${msg}` : msg;
      state.lastError = text;
      state.errorLines.push(text);
      if (state.errorLines.length > 50) state.errorLines.shift();
      if (j.object && !state.failedFiles.includes(j.object)) state.failedFiles.push(j.object);
      return true;
    }
    return false;
  }

  // Text fallback for old rclone without --use-json-log: "... 1.2 MiB / 10 MiB, 12%, 1.1 MiB/s, ETA 8s"
  const m = /Transferred:\s+([\d.]+\s*\S*?B)\s*\/\s*([\d.]+\s*\S*?B),\s*(\d+)%(?:,\s*([\d.]+\s*\S*?B)\/s)?/i.exec(
    trimmed,
  );
  if (m) {
    const toBytes = (v: string) => {
      const mm = /([\d.]+)\s*([KMGTP]?)i?B/i.exec(v);
      if (!mm) return 0;
      return Number(mm[1]) * 1024 ** ['', 'K', 'M', 'G', 'T', 'P'].indexOf((mm[2] ?? '').toUpperCase());
    };
    applyStats(
      state,
      { bytes: toBytes(m[1] ?? ''), totalBytes: toBytes(m[2] ?? ''), speed: m[4] ? toBytes(m[4]) : 0 },
      now,
    );
    return true;
  }
  if (/\b(ERROR|CRITICAL)\b/.test(trimmed)) {
    state.lastError = trimmed;
    state.errorLines.push(trimmed);
    return true;
  }
  if (/Attempt \d+\/\d+ failed/i.test(trimmed)) {
    state.retries++;
    return true;
  }
  return false;
}

function applyStats(state: TransferState, s: RcloneStats, now: number): void {
  const prevBytes = state.bytes;
  const prevAt = state.sampleAt;
  if (s.bytes !== undefined) state.bytes = s.bytes;
  if (s.totalBytes !== undefined) state.totalBytes = s.totalBytes;
  if (s.transfers !== undefined) state.transfersDone = s.transfers;
  if (s.totalTransfers !== undefined) state.totalTransfers = s.totalTransfers;
  if (s.checks !== undefined) state.checks = s.checks;
  if (s.errors !== undefined) state.errors = s.errors;
  state.active = (s.transferring ?? []).map((t) => ({
    name: t.name,
    percentage: t.percentage ?? 0,
    bytes: t.bytes ?? 0,
    size: t.size ?? 0,
    speed: t.speed ?? 0,
  }));

  const dt = (now - prevAt) / 1000;
  const instant = dt > 0 ? Math.max(0, state.bytes - prevBytes) / dt : 0;
  const reported = s.speed && s.speed > 0 ? s.speed : state.active.reduce((sum, a) => sum + a.speed, 0);
  const sample = reported > 0 ? reported : instant;
  state.speed = state.speed === 0 ? sample : state.speed * (1 - SPEED_SMOOTHING) + sample * SPEED_SMOOTHING;
  state.sampleAt = now;

  const elapsedSec = s.elapsedTime ?? (now - state.startedAt) / 1000;
  state.avgSpeed = elapsedSec > 0 ? state.bytes / elapsedSec : 0;
  const total = effectiveTotal(state);
  const remaining = Math.max(0, total - state.bytes);
  state.etaSeconds = typeof s.eta === 'number' ? s.eta : state.speed > 0 ? remaining / state.speed : null;
  if (remaining === 0 && total > 0) state.etaSeconds = 0;
}

export function effectiveTotal(state: TransferState): number {
  return Math.max(state.totalBytes, state.expectedBytes, state.bytes);
}

export function percent(state: TransferState): number {
  const total = effectiveTotal(state);
  if (total <= 0) return 0;
  return Math.min(100, (state.bytes / total) * 100);
}

// ---------------------------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------------------------

export interface TransferResult {
  status: TransferStatus;
  exitCode: number | null;
  state: TransferState;
  durationMs: number;
  error: ClassifiedError | undefined;
}

export interface RunTransferOptions {
  expected: { bytes: number; files: number };
  signal?: AbortSignal;
  onUpdate?: (state: TransferState) => void;
}

export async function runTransfer(
  rclone: RcloneService,
  built: BuiltTransfer,
  opts: RunTransferOptions,
): Promise<TransferResult> {
  const state = initialState(opts.expected);
  const res = await rclone.run(built.args, {
    signal: opts.signal,
    captureStdout: false,
    onStderrLine: (line) => {
      if (applyLogLine(state, line)) opts.onUpdate?.(state);
    },
  });
  state.elapsedMs = Date.now() - state.startedAt;
  let status: TransferStatus;
  let error: ClassifiedError | undefined;
  if (res.aborted) {
    status = 'cancelled';
  } else if (res.code === 0) {
    status = 'success';
  } else {
    error = classifyRcloneError(state.errorLines.join('\n') || res.stderr);
    status = state.transfersDone > 0 ? 'partial' : 'failed';
  }
  opts.onUpdate?.(state);
  return { status, exitCode: res.code, state, durationMs: res.durationMs, error };
}
