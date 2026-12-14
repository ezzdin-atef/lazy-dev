import os from 'node:os';
import path from 'node:path';

/** "WNH UAT" + "/home/user" -> "WNH UAT:/home/user". Paths without a leading / are relative to the login directory. */
export function remoteSpec(remote: string, remotePath: string): string {
  return `${remote}:${remotePath}`;
}

/** Normalise a remote path: forward slashes, no duplicate or trailing slashes (except root "/"). "" means the login directory. */
export function normalizeRemotePath(p: string): string {
  let v = p.trim().replace(/\\/g, '/');
  if (v === '' || v === '.' || v === './' || v === '~' || v === '~/') return '';
  if (v.startsWith('~/')) v = v.slice(2);
  const absolute = v.startsWith('/');
  const parts = v.split('/').filter((s) => s !== '' && s !== '.');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!absolute) out.push('..');
    } else {
      out.push(part);
    }
  }
  const joined = out.join('/');
  return absolute ? `/${joined}` : joined;
}

export function joinRemote(base: string, ...parts: string[]): string {
  const b = normalizeRemotePath(base);
  const rest = parts.filter((p) => p !== '').join('/');
  if (!rest) return b;
  if (b === '') return normalizeRemotePath(rest);
  return normalizeRemotePath(`${b === '/' ? '' : b}/${rest}`);
}

/** Parent of a remote path. Returns null at the top ("" or "/"). */
export function remoteParent(p: string): string | null {
  const n = normalizeRemotePath(p);
  if (n === '' || n === '/') return null;
  const idx = n.lastIndexOf('/');
  if (idx < 0) return '';
  if (idx === 0) return '/';
  return n.slice(0, idx);
}

export function remoteBasename(p: string): string {
  const n = normalizeRemotePath(p);
  const idx = n.lastIndexOf('/');
  return idx < 0 ? n : n.slice(idx + 1);
}

/** For display: "" -> "~ (login directory)". */
export function displayRemotePath(p: string): string {
  const n = normalizeRemotePath(p);
  return n === '' ? '~' : n;
}

/**
 * Clean a path the user typed or pasted: trims whitespace and surrounding quotes, accepts
 * PowerShell drag-and-drop ("& 'C:\path'"), file:// URLs, ~ and %VAR% / $env:VAR, then resolves it.
 */
export function cleanLocalPath(input: string, cwd = process.cwd()): string {
  let v = input.trim();
  if (v.startsWith('& ')) v = v.slice(2).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  if (v.toLowerCase().startsWith('file://')) {
    try {
      v = decodeURIComponent(new URL(v).pathname);
      if (/^\/[a-zA-Z]:/.test(v)) v = v.slice(1);
    } catch {
      /* keep as is */
    }
  }
  v = v.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, name: string) => process.env[name] ?? m);
  v = v.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (m, name: string) => process.env[name] ?? m);
  if (v === '~') v = os.homedir();
  else if (v.startsWith('~/') || v.startsWith('~\\')) v = path.join(os.homedir(), v.slice(2));
  if (v === '') return cwd;
  return path.resolve(cwd, v);
}

/** True when a user-supplied source means "the contents of" a directory (rsync convention: trailing slash). */
export function hasTrailingSeparator(p: string): boolean {
  return /[\\/]$/.test(p.trim().replace(/["']$/, ''));
}

export function pushRecent<T>(list: readonly T[], item: T, max: number, same: (a: T, b: T) => boolean): T[] {
  return [item, ...list.filter((x) => !same(x, item))].slice(0, max);
}
