import fs from 'node:fs';
import path from 'node:path';

export interface LocalEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modTime: Date | undefined;
  hidden: boolean;
  /** Broken symlinks or unreadable entries. */
  error?: string;
}

export function isHiddenName(name: string): boolean {
  return name.startsWith('.') || /^(desktop\.ini|thumbs\.db|\$recycle\.bin|system volume information)$/i.test(name);
}

export function listLocal(dir: string, opts: { showHidden?: boolean } = {}): LocalEntry[] {
  const dirents = fs.readdirSync(dir, { withFileTypes: true });
  const entries: LocalEntry[] = [];
  for (const d of dirents) {
    const hidden = isHiddenName(d.name);
    if (hidden && !opts.showHidden) continue;
    const full = path.join(dir, d.name);
    try {
      const st = fs.statSync(full);
      entries.push({ name: d.name, path: full, isDir: st.isDirectory(), size: st.size, modTime: st.mtime, hidden });
    } catch (err) {
      entries.push({
        name: d.name,
        path: full,
        isDir: d.isDirectory(),
        size: 0,
        modTime: undefined,
        hidden,
        error: (err as NodeJS.ErrnoException).code ?? 'unreadable',
      });
    }
  }
  return entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
  });
}

/** Windows drive roots that exist (C:\, D:\ ...). Empty on other platforms. */
export function listDrives(): string[] {
  if (process.platform !== 'win32') return [];
  const drives: string[] = [];
  for (let c = 65; c <= 90; c++) {
    const root = `${String.fromCharCode(c)}:\\`;
    try {
      fs.accessSync(root);
      drives.push(root);
    } catch {
      /* not mounted */
    }
  }
  return drives;
}

export function localParent(dir: string): string | null {
  const parent = path.dirname(dir);
  return parent === dir ? null : parent;
}

export function statLocal(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/** Free bytes on the volume holding `p` (or its nearest existing parent). null if unknown. */
export function freeSpace(p: string): number | null {
  let dir = path.resolve(p);
  for (;;) {
    try {
      const s = fs.statfsSync(dir);
      return s.bavail * s.bsize;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
}
