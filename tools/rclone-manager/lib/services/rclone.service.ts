import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '#shared/errors.ts';
import { classifyRcloneError } from '../utils/rclone-errors.ts';
import { logger } from '../utils/logger.ts';
import { runProcess, type RunOptions, type RunResult } from '#shared/utils/process.ts';

export interface RcloneVersion {
  raw: string;
  major: number;
  minor: number;
  patch: number;
}

export interface RcloneFeatures {
  version: RcloneVersion;
  flags: ReadonlySet<string>;
  /** rclone >= 1.64 can upload a single file over several streams to backends that support it (sftp included). */
  multiThreadUpload: boolean;
  jsonLog: boolean;
}

export function parseVersion(output: string): RcloneVersion | null {
  const m = /rclone\s+v?(\d+)\.(\d+)(?:\.(\d+))?([^\s]*)/i.exec(output);
  if (!m) return null;
  return {
    raw: `v${m[1]}.${m[2]}.${m[3] ?? '0'}${m[4] ?? ''}`,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3] ?? 0),
  };
}

export function versionAtLeast(v: RcloneVersion, major: number, minor: number, patch = 0): boolean {
  if (v.major !== major) return v.major > major;
  if (v.minor !== minor) return v.minor > minor;
  return v.patch >= patch;
}

/** Extract long flag names from `rclone help flags` output. */
export function parseFlags(helpOutput: string): Set<string> {
  const flags = new Set<string>();
  for (const line of helpOutput.split(/\r?\n/)) {
    const m = /^\s*(?:-\w,\s+)?--([a-z0-9][a-z0-9-]*)/i.exec(line);
    if (m?.[1]) flags.add(m[1]);
  }
  return flags;
}

export type RcCall = <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>) => Promise<T>;

export interface RcloneServiceOptions {
  /** Extra args placed before every command (used by tests to run a mock script through node). */
  prefixArgs?: string[];
  configPath?: string;
}

/** Thin, safe wrapper around the rclone executable. All calls use argument arrays: no shell, no injection. */
export class RcloneService {
  /** The rclone config password, if the config is encrypted. Kept in memory only and passed via environment. */
  private configPass: string | undefined;
  private featuresCache: Promise<RcloneFeatures> | undefined;

  readonly binary: string;
  private readonly opts: RcloneServiceOptions;

  constructor(binary: string, opts: RcloneServiceOptions = {}) {
    this.binary = binary;
    this.opts = opts;
  }

  setConfigPassword(pass: string | undefined): void {
    this.configPass = pass;
  }

  get hasConfigPassword(): boolean {
    return this.configPass !== undefined;
  }

  env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, RCLONE_ASK_PASSWORD: 'false', ...extra };
    if (this.opts.configPath) env.RCLONE_CONFIG = this.opts.configPath;
    if (this.configPass !== undefined) env.RCLONE_CONFIG_PASS = this.configPass;
    return env;
  }

  async run(
    args: readonly string[],
    opts: Omit<RunOptions, 'env'> & { env?: NodeJS.ProcessEnv } = {},
  ): Promise<RunResult> {
    logger.debug(`rclone ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
    try {
      return await runProcess(this.binary, [...(this.opts.prefixArgs ?? []), ...args], {
        ...opts,
        env: this.env(opts.env),
      });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === 'ENOENT' || e.code === 'EACCES') {
        throw new AppError('RCLONE_NOT_FOUND', `Cannot run rclone at ${this.binary}`, {
          hint: 'Set the rclone path in Settings, or run `rclone-manager doctor`.',
          cause: err,
        });
      }
      throw err;
    }
  }

  /** Run and throw a classified AppError on failure. */
  async exec(args: readonly string[], opts: Omit<RunOptions, 'env'> = {}): Promise<RunResult> {
    const res = await this.run(args, opts);
    if (res.aborted) throw new AppError('CANCELLED', 'Cancelled');
    if (res.timedOut) {
      throw new AppError('TIMEOUT', 'rclone did not finish in time', {
        hint: 'The server may be slow or unreachable. Try "Test connection".',
      });
    }
    if (res.code !== 0) throw this.errorFrom(res.stderr || res.stdout);
    return res;
  }

  async json<T>(args: readonly string[], opts: Omit<RunOptions, 'env'> = {}): Promise<T> {
    const res = await this.exec(args, opts);
    try {
      return JSON.parse(res.stdout) as T;
    } catch (err) {
      throw new AppError('UNKNOWN', 'rclone returned output that is not valid JSON', {
        detail: res.stdout.slice(0, 300),
        cause: err,
      });
    }
  }

  errorFrom(text: string): AppError {
    const c = classifyRcloneError(text);
    logger.warn(`rclone error [${c.code}]: ${c.detail}`);
    return new AppError(c.code, c.title, { hint: c.hint, detail: c.detail });
  }

  async version(): Promise<RcloneVersion> {
    const res = await this.run(['version'], { timeoutMs: 15000 });
    const v = parseVersion(res.stdout);
    if (!v) {
      throw new AppError('RCLONE_NOT_FOUND', `${this.binary} does not look like rclone`, {
        detail: (res.stdout || res.stderr).slice(0, 200),
      });
    }
    return v;
  }

  features(): Promise<RcloneFeatures> {
    this.featuresCache ??= (async () => {
      const [version, help] = await Promise.all([this.version(), this.run(['help', 'flags'], { timeoutMs: 15000 })]);
      const flags = parseFlags(help.stdout);
      return {
        version,
        flags,
        multiThreadUpload: versionAtLeast(version, 1, 64),
        jsonLog: flags.has('use-json-log'),
      };
    })();
    return this.featuresCache;
  }

  async configFile(): Promise<string | undefined> {
    const res = await this.run(['config', 'file'], { timeoutMs: 15000 });
    const line = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1);
    return line && !/^configuration file/i.test(line) ? line : undefined;
  }

  /**
   * Start a private, short-lived `rclone rcd` bound to 127.0.0.1 with random credentials (passed by
   * environment, never on the command line) and call its API. Used for config changes so that
   * passwords travel in an HTTP body instead of process arguments, where other users could read them.
   */
  async withRc<T>(fn: (call: RcCall) => Promise<T>): Promise<T> {
    const port = await freePort();
    const user = crypto.randomBytes(12).toString('hex');
    const pass = crypto.randomBytes(24).toString('hex');
    const child = spawn(this.binary, [...(this.opts.prefixArgs ?? []), 'rcd', '--rc-addr', `127.0.0.1:${port}`], {
      env: this.env({ RCLONE_RC_USER: user, RCLONE_RC_PASS: pass }),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    let exited = false;
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 65536) stderr += d.toString();
    });
    child.on('exit', () => {
      exited = true;
    });
    child.on('error', () => {
      exited = true;
    });
    const auth = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
    const call: RcCall = async <R>(method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: auth },
        body: JSON.stringify(params),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) throw this.errorFrom(String(body.error ?? `rc ${method} failed with HTTP ${res.status}`));
      return body as R;
    };
    try {
      const deadline = Date.now() + 15000;
      for (;;) {
        if (exited) throw this.errorFrom(stderr || 'rclone rcd exited unexpectedly');
        try {
          // Any HTTP answer means the server is up; only network errors (TypeError) mean "not yet".
          await call('rc/noop');
          break;
        } catch (err) {
          if (!(err instanceof TypeError)) throw err;
          if (Date.now() > deadline) throw this.errorFrom(stderr || 'rclone rcd did not start in time');
          await new Promise((r) => setTimeout(r, 150));
        }
      }
      return await fn(call);
    } finally {
      child.kill();
    }
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Locating rclone
// ---------------------------------------------------------------------------------------------

export interface RcloneCandidate {
  path: string;
  source: 'settings' | 'env' | 'PATH' | 'common location' | 'managed install';
}

const exe = process.platform === 'win32' ? 'rclone.exe' : 'rclone';

/** All places rclone might live, most preferred first. Only returns files that exist. */
export function findRcloneCandidates(opts: { settingsPath?: string; managedBin: string }): RcloneCandidate[] {
  const out: RcloneCandidate[] = [];
  const add = (p: string | undefined, source: RcloneCandidate['source']) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (out.some((c) => c.path.toLowerCase() === resolved.toLowerCase())) return;
    if (isFile(resolved)) out.push({ path: resolved, source });
  };

  add(opts.settingsPath, 'settings');
  add(process.env.RCLONE_MANAGER_RCLONE, 'env');

  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) add(path.join(dir.replace(/^"|"$/g, ''), exe), 'PATH');

  add(path.join(opts.managedBin, exe), 'managed install');

  const home = os.homedir();
  const common: string[] = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    common.push(
      path.join(home, 'tools', 'rclone', exe),
      path.join(home, 'rclone', exe),
      path.join(home, 'bin', exe),
      path.join(home, 'scoop', 'shims', exe),
      path.join(local, 'Programs', 'rclone', exe),
      path.join(local, 'Microsoft', 'WinGet', 'Links', exe),
      path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'chocolatey', 'bin', exe),
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'rclone', exe),
      'C:\\rclone\\rclone.exe',
    );
    common.push(...globOneLevel(path.join(local, 'Microsoft', 'WinGet', 'Packages'), /^Rclone\.Rclone/i, exe));
    common.push(...globOneLevel(path.join(home, 'Downloads'), /^rclone-v[\d.]+-windows/i, exe));
  } else {
    common.push(
      '/opt/homebrew/bin/rclone',
      '/usr/local/bin/rclone',
      '/usr/bin/rclone',
      '/snap/bin/rclone',
      path.join(home, '.local', 'bin', 'rclone'),
      path.join(home, 'bin', 'rclone'),
    );
  }
  for (const c of common) add(c, 'common location');
  return out;
}

/** dir/<match>/[<sub>/]exe — release zips unpack to a versioned folder. */
function globOneLevel(dir: string, match: RegExp, file: string): string[] {
  const results: string[] = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!match.test(name)) continue;
      const base = path.join(dir, name);
      results.push(path.join(base, file));
      try {
        for (const sub of fs.readdirSync(base)) results.push(path.join(base, sub, file));
      } catch {
        /* not a dir */
      }
    }
  } catch {
    /* dir missing */
  }
  return results;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
