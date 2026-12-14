import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  /** Written to stdin, then stdin is closed. Without it stdin is closed immediately so nothing can block on a prompt. */
  input?: string | Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  onSpawn?: (child: ChildProcess) => void;
  /** Keep stdout in memory (default true). Turn off for chatty commands. */
  captureStdout?: boolean;
  cwd?: string;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

const MAX_CAPTURE = 32 * 1024 * 1024;

/**
 * Run an executable with an argument array. Never uses a shell, so paths with spaces or
 * characters like & ; | $ are passed through untouched and cannot inject commands.
 */
export function runProcess(command: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], {
        env: opts.env ?? process.env,
        cwd: opts.cwd,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err as Error);
      return;
    }
    opts.onSpawn?.(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    const capture = opts.captureStdout !== false;

    const stdoutRl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    stdoutRl.on('line', (line) => {
      if (capture && stdout.length < MAX_CAPTURE) stdout += `${line}\n`;
      opts.onStdoutLine?.(line);
    });
    const stderrRl = readline.createInterface({ input: child.stderr!, crlfDelay: Infinity });
    stderrRl.on('line', (line) => {
      if (stderr.length < MAX_CAPTURE) stderr += `${line}\n`;
      opts.onStderrLine?.(line);
    });

    child.stdin!.on('error', () => {
      /* child exited before reading stdin */
    });
    if (opts.input !== undefined) child.stdin!.end(opts.input);
    else child.stdin!.end();

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, opts.timeoutMs)
      : undefined;

    const onAbort = () => {
      aborted = true;
      child.kill();
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    let stdoutClosed = false;
    let stderrClosed = false;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const finish = () => {
      if (!exit || !stdoutClosed || !stderrClosed) return;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ ...exit, stdout, stderr, timedOut, aborted, durationMs: Date.now() - started });
    };
    stdoutRl.on('close', () => {
      stdoutClosed = true;
      finish();
    });
    stderrRl.on('close', () => {
      stderrClosed = true;
      finish();
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      exit = { code, signal };
      finish();
    });
  });
}
