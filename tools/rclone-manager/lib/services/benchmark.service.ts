import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILT_IN_PRESETS } from '../config/presets.ts';
import { AppError } from '#shared/errors.ts';
import { classifyRcloneError } from '../utils/rclone-errors.ts';
import { joinRemote, remoteSpec } from '../utils/paths.ts';
import type { RcloneService } from './rclone.service.ts';
import { QUICK_FLAGS } from './remote-fs.service.ts';
import { applyLogLine, initialState, type TransferState } from './transfer.service.ts';

export type BenchDirection = 'upload' | 'download';

export interface BenchmarkResult {
  direction: BenchDirection;
  streams: number;
  bytes: number;
  elapsedMs: number;
  speed: number;
  error?: string;
}

export interface BenchmarkOptions {
  remote: string;
  /** Remote directory to create the temporary benchmark folder in. "" = login directory. */
  remoteDir: string;
  sizeBytes: number;
  streams: number[];
  directions: BenchDirection[];
  signal?: AbortSignal;
  onRunStart?: (label: string) => void;
  onProgress?: (state: TransferState) => void;
  onResult?: (r: BenchmarkResult) => void;
}

export const BENCH_DIR_PREFIX = '.rclone-manager-bench-';

export interface Recommendation {
  streams: number;
  preset: string;
  reason: string;
}

/**
 * Pick the smallest stream count within 10% of the best measured speed: more streams that do not
 * help only add server load. Upload results weigh the same as download results.
 */
export function recommendPreset(results: BenchmarkResult[]): Recommendation | null {
  const ok = results.filter((r) => !r.error && r.speed > 0);
  if (ok.length === 0) return null;
  const byStreams = new Map<number, number[]>();
  for (const r of ok) byStreams.set(r.streams, [...(byStreams.get(r.streams) ?? []), r.speed]);
  const directions = new Set(ok.map((r) => r.direction)).size;
  const avg = [...byStreams.entries()]
    .filter(([, speeds]) => speeds.length === directions)
    .map(([streams, speeds]) => ({ streams, speed: speeds.reduce((a, b) => a + b, 0) / speeds.length }))
    .sort((a, b) => a.streams - b.streams);
  if (avg.length === 0) return null;
  const best = Math.max(...avg.map((a) => a.speed));
  const pick = avg.find((a) => a.speed >= best * 0.9) ?? avg[avg.length - 1]!;
  const preset =
    [...BUILT_IN_PRESETS].sort(
      (a, b) => Math.abs(a.streams - pick.streams) - Math.abs(b.streams - pick.streams) || a.streams - b.streams,
    )[0]?.name ?? 'Standard';
  const fastest = avg.find((a) => a.speed === best)!;
  const reason =
    pick.streams === fastest.streams
      ? `${pick.streams} stream(s) gave the best speed.`
      : `${pick.streams} stream(s) reached ${Math.round((pick.speed / best) * 100)}% of the best result (${fastest.streams} streams) with less load on the server.`;
  return { streams: pick.streams, preset, reason };
}

async function makeTestFile(file: string, size: number): Promise<void> {
  const fh = await fs.promises.open(file, 'w');
  try {
    const chunk = 1024 * 1024;
    for (let written = 0; written < size; written += chunk) {
      await fh.write(crypto.randomBytes(Math.min(chunk, size - written)));
    }
  } finally {
    await fh.close();
  }
}

/** Upload/download a random test file with different stream counts. Always cleans up the remote folder it creates. */
export async function runBenchmark(rclone: RcloneService, opts: BenchmarkOptions): Promise<BenchmarkResult[]> {
  const id = crypto.randomBytes(4).toString('hex');
  const localDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rclone-manager-bench-'));
  const localFile = path.join(localDir, 'bench.bin');
  const remoteDir = joinRemote(opts.remoteDir, `${BENCH_DIR_PREFIX}${id}`);
  const results: BenchmarkResult[] = [];
  let remoteCreated = false;

  const runOne = async (direction: BenchDirection, streams: number, src: string, dst: string, record = true) => {
    opts.onRunStart?.(`${direction === 'upload' ? 'Upload' : 'Download'} · ${streams} stream(s)`);
    const state = initialState({ bytes: opts.sizeBytes, files: 1 });
    const args = [
      'copyto',
      src,
      dst,
      '--multi-thread-streams',
      String(streams),
      '--multi-thread-cutoff',
      '1M',
      '--transfers',
      '1',
      '--use-json-log',
      '--log-level',
      'INFO',
      '--stats',
      '500ms',
      '--stats-log-level',
      'NOTICE',
      ...QUICK_FLAGS,
    ];
    const started = Date.now();
    const res = await rclone.run(args, {
      signal: opts.signal,
      captureStdout: false,
      onStderrLine: (l) => {
        if (applyLogLine(state, l)) opts.onProgress?.(state);
      },
    });
    const elapsedMs = Date.now() - started;
    if (res.aborted) throw new AppError('CANCELLED', 'Benchmark cancelled');
    const result: BenchmarkResult = {
      direction,
      streams,
      bytes: opts.sizeBytes,
      elapsedMs,
      speed: res.code === 0 ? opts.sizeBytes / (elapsedMs / 1000) : 0,
    };
    if (res.code !== 0) result.error = classifyRcloneError(state.errorLines.join('\n') || res.stderr).title;
    if (record) {
      results.push(result);
      opts.onResult?.(result);
    }
    return result;
  };

  try {
    await makeTestFile(localFile, opts.sizeBytes);
    for (const streams of opts.streams) {
      const remoteFile = joinRemote(remoteDir, `bench-${streams}.bin`);
      let uploaded = false;
      {
        // Downloads need the file on the remote, so the upload always runs; it is only reported when asked for.
        const r = await runOne(
          'upload',
          streams,
          localFile,
          remoteSpec(opts.remote, remoteFile),
          opts.directions.includes('upload'),
        );
        remoteCreated = true;
        uploaded = !r.error;
      }
      if (opts.directions.includes('download') && uploaded) {
        await runOne(
          'download',
          streams,
          remoteSpec(opts.remote, remoteFile),
          path.join(localDir, `down-${streams}.bin`),
        );
      }
    }
  } finally {
    if (remoteCreated && remoteDir.split('/').pop()?.startsWith(BENCH_DIR_PREFIX)) {
      await rclone
        .run(['purge', remoteSpec(opts.remote, remoteDir), ...QUICK_FLAGS], { timeoutMs: 120000 })
        .catch(() => undefined);
    }
    await fs.promises.rm(localDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return results;
}
