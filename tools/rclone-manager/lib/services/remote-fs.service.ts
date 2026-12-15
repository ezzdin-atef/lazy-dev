import { AppError } from '#shared/errors.ts';
import { joinRemote, normalizeRemotePath, remoteBasename, remoteParent, remoteSpec } from '../utils/paths.ts';
import type { RcloneService } from './rclone.service.ts';

export interface RemoteEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modTime: string;
  mimeType: string | undefined;
}

interface LsJsonItem {
  Path: string;
  Name: string;
  Size: number;
  MimeType?: string;
  ModTime: string;
  IsDir: boolean;
}

/** Flags that keep interactive operations snappy when a server is unreachable. */
export const QUICK_FLAGS = ['--contimeout', '15s', '--timeout', '30s', '--low-level-retries', '2', '--retries', '1'];

export function sortEntries(entries: RemoteEntry[]): RemoteEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
  });
}

/** Operations on a remote filesystem, all based on structured rclone commands (lsjson, size --json...). */
export class RemoteFsService {
  private readonly rclone: RcloneService;

  constructor(rclone: RcloneService) {
    this.rclone = rclone;
  }

  async list(
    remote: string,
    dir: string,
    opts: { dirsOnly?: boolean; signal?: AbortSignal } = {},
  ): Promise<RemoteEntry[]> {
    const args = ['lsjson', remoteSpec(remote, dir), ...QUICK_FLAGS];
    if (opts.dirsOnly) args.push('--dirs-only');
    const items = await this.rclone.json<LsJsonItem[]>(args, { timeoutMs: 120000, signal: opts.signal });
    return sortEntries(
      items.map((i) => ({
        name: i.Name,
        path: joinRemote(dir, i.Name),
        isDir: i.IsDir,
        size: i.Size,
        modTime: i.ModTime,
        mimeType: i.MimeType,
      })),
    );
  }

  async stat(remote: string, p: string): Promise<RemoteEntry | null> {
    try {
      const item = await this.rclone.json<LsJsonItem | null>(
        ['lsjson', '--stat', remoteSpec(remote, p), ...QUICK_FLAGS],
        {
          timeoutMs: 60000,
        },
      );
      if (!item) return null;
      return {
        name: item.Name,
        path: p,
        isDir: item.IsDir,
        size: item.Size,
        modTime: item.ModTime,
        mimeType: item.MimeType,
      };
    } catch (err) {
      if ((err as { code?: string }).code === 'REMOTE_NOT_FOUND') return null;
      throw err;
    }
  }

  async mkdir(remote: string, p: string): Promise<void> {
    await this.rclone.exec(['mkdir', remoteSpec(remote, p), ...QUICK_FLAGS], { timeoutMs: 60000 });
  }

  /** Rename within the same remote (server-side move). */
  async rename(remote: string, from: string, newName: string): Promise<string> {
    const parent = remoteParent(from) ?? '';
    const to = joinRemote(parent, newName);
    await this.rclone.exec(['moveto', remoteSpec(remote, from), remoteSpec(remote, to), ...QUICK_FLAGS], {
      timeoutMs: 300000,
    });
    return to;
  }

  /**
   * Move or copy within one remote (done by the server where the backend supports it). Like mv/cp, an existing
   * folder or a trailing slash means "into". Never overwrites. Returns the final path.
   */
  async relocate(mode: 'move' | 'copy', remote: string, fromRaw: string, toRaw: string): Promise<string> {
    const from = normalizeRemotePath(fromRaw);
    const name = remoteBasename(from);
    if (!name) throw new AppError('INVALID_INPUT', `The top folder cannot be ${mode === 'move' ? 'moved' : 'copied'}`);
    if (!(await this.stat(remote, from))) throw new AppError('REMOTE_NOT_FOUND', `Not found on ${remote}: ${from}`);

    let to = normalizeRemotePath(toRaw);
    const into = remoteParent(to) === null || /[\\/]$/.test(toRaw.trim());
    let existing = into ? null : await this.stat(remote, to);
    if (into || existing?.isDir) {
      to = joinRemote(to, name);
      existing = await this.stat(remote, to);
    }
    if (to === from || to.startsWith(`${from}/`))
      throw new AppError('INVALID_INPUT', `Cannot ${mode} ${from} onto or into itself`);
    if (existing)
      throw new AppError('INVALID_INPUT', `${to} already exists on ${remote}`, { hint: 'Pick another name.' });

    // No time limit: big items take a while.
    await this.rclone.exec([`${mode}to`, remoteSpec(remote, from), remoteSpec(remote, to), '--retries', '1']);
    return to;
  }

  async deleteFile(remote: string, p: string): Promise<void> {
    await this.rclone.exec(['deletefile', remoteSpec(remote, p), ...QUICK_FLAGS], { timeoutMs: 60000 });
  }

  /** Delete a directory and everything in it. Callers must get explicit confirmation first. */
  async purge(remote: string, p: string): Promise<void> {
    await this.rclone.exec(['purge', remoteSpec(remote, p), ...QUICK_FLAGS], { timeoutMs: 600000 });
  }

  /** Count and total size, using the same filters as a transfer would. */
  async size(
    target: string,
    filterArgs: string[] = [],
    signal?: AbortSignal,
  ): Promise<{ count: number; bytes: number }> {
    const res = await this.rclone.json<{ count: number; bytes: number }>(
      ['size', '--json', target, ...filterArgs, ...QUICK_FLAGS],
      {
        timeoutMs: 300000,
        signal,
      },
    );
    return { count: res.count, bytes: res.bytes };
  }

  /** Write a small file from memory (used by the write-access test). */
  async writeText(remote: string, p: string, content: string): Promise<void> {
    await this.rclone.exec(['rcat', remoteSpec(remote, p), ...QUICK_FLAGS], { input: content, timeoutMs: 60000 });
  }
}
