import net from 'node:net';
import { classifyRcloneError } from '../utils/errors.js';
import { joinRemote } from '../utils/paths.js';
import type { RemoteFsService } from './remote-fs.service.js';
import type { RemoteInfo } from './remote.service.js';

export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  banner?: string;
  error?: string;
}

/** Open a TCP connection and read the SSH banner ("SSH-2.0-OpenSSH_9.6"). Proves the host and port are reachable. */
export function probeSsh(host: string, port: number, timeoutMs = 8000): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect({ host: host.replace(/^\[|\]$/g, ''), port });
    let settled = false;
    let buffer = '';
    const done = (r: ProbeResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(r);
    };
    socket.setTimeout(timeoutMs, () =>
      done({
        ok: false,
        latencyMs: Date.now() - started,
        error: `No answer within ${Math.round(timeoutMs / 1000)}s (timeout)`,
      }),
    );
    let connectedAt = 0;
    socket.on('connect', () => {
      connectedAt = Date.now();
    });
    socket.on('data', (d: Buffer) => {
      buffer += d.toString('latin1');
      const line = buffer.split(/\r?\n/)[0] ?? '';
      if (buffer.includes('\n') || buffer.length > 255) {
        const latency = (connectedAt || Date.now()) - started;
        if (line.startsWith('SSH-')) done({ ok: true, latencyMs: latency, banner: line.trim() });
        else
          done({
            ok: false,
            latencyMs: latency,
            error: `Port is open but did not answer like an SSH server: ${line.slice(0, 80)}`,
          });
      }
    });
    socket.on('error', (err: NodeJS.ErrnoException) => {
      done({ ok: false, latencyMs: Date.now() - started, error: `${err.code ?? ''} ${err.message}`.trim() });
    });
    socket.on('close', () => {
      if (connectedAt)
        done({ ok: false, latencyMs: connectedAt - started, error: 'Connection closed before the SSH banner' });
    });
  });
}

export interface CheckStep {
  name: string;
  ok: boolean;
  skipped?: boolean;
  detail: string;
  hint?: string;
  ms?: number;
}

/** Run the standard connection checks for a remote. Write test only runs when asked. */
export async function runConnectionChecks(
  remote: RemoteInfo,
  fsvc: RemoteFsService,
  opts: { defaultDir?: string; writeTest?: boolean; onStep?: (s: CheckStep) => void } = {},
): Promise<CheckStep[]> {
  const steps: CheckStep[] = [];
  const push = (s: CheckStep) => {
    steps.push(s);
    opts.onStep?.(s);
  };

  if (remote.type === 'sftp' && remote.host) {
    const port = Number(remote.port ?? 22);
    const r = await probeSsh(remote.host, port);
    push({
      name: 'SSH connectivity',
      ok: r.ok,
      detail: r.ok ? `${remote.host}:${port} answered in ${r.latencyMs} ms (${r.banner})` : (r.error ?? 'failed'),
      hint: r.ok ? undefined : classifyRcloneError(r.error ?? '').hint,
      ms: r.latencyMs,
    });
    if (!r.ok) return steps;
  }

  let t = Date.now();
  try {
    const entries = await fsvc.list(remote.name, '');
    push({
      name: 'Authentication',
      ok: true,
      detail: `Logged in and listed ${entries.length} item(s)`,
      ms: Date.now() - t,
    });
  } catch (err) {
    const e = err as { message: string; hint?: string; detail?: string };
    push({
      name: 'Authentication',
      ok: false,
      detail: `${e.message}${e.detail ? ` — ${e.detail}` : ''}`,
      hint: e.hint,
      ms: Date.now() - t,
    });
    return steps;
  }

  const dir = opts.defaultDir ?? '';
  if (dir) {
    t = Date.now();
    try {
      const entries = await fsvc.list(remote.name, dir);
      push({ name: 'Directory access', ok: true, detail: `${dir}: ${entries.length} item(s)`, ms: Date.now() - t });
    } catch (err) {
      const e = err as { message: string; hint?: string };
      push({ name: 'Directory access', ok: false, detail: `${dir}: ${e.message}`, hint: e.hint, ms: Date.now() - t });
    }
  } else {
    push({ name: 'Directory access', ok: true, skipped: true, detail: 'No default directory set' });
  }

  if (opts.writeTest) {
    const name = `.rclone-manager-write-test-${Date.now()}.txt`;
    const p = joinRemote(dir, name);
    t = Date.now();
    try {
      await fsvc.writeText(remote.name, p, 'rclone-manager write test\n');
      await fsvc.deleteFile(remote.name, p);
      push({ name: 'Write access', ok: true, detail: `Created and removed ${p}`, ms: Date.now() - t });
    } catch (err) {
      const e = err as { message: string; hint?: string };
      push({ name: 'Write access', ok: false, detail: e.message, hint: e.hint, ms: Date.now() - t });
    }
  }
  return steps;
}
