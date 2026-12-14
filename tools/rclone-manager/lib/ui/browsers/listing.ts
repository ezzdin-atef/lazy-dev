import { displayWidth, formatBytes, formatDate, padEnd, truncate } from '../../utils/format.ts';
import { c, icon } from '../components/theme.ts';

/** One aligned line for a file or folder in a browser list. */
export function entryLabel(e: {
  name: string;
  isDir: boolean;
  size: number;
  modTime?: string | Date | undefined;
  error?: string;
}): string {
  const cols = process.stdout.columns || 100;
  const nameWidth = Math.max(16, Math.min(60, cols - 42));
  const name = e.isDir ? `${e.name}/` : e.name;
  const label = `${e.isDir ? icon.folder : icon.file} ${truncate(name, nameWidth)}`;
  const styled = e.isDir ? c.dir(label) : label;
  const size = e.isDir ? '' : formatBytes(e.size);
  const date = e.modTime ? formatDate(e.modTime) : '';
  const extra = e.error ? c.err(` (${e.error})`) : '';
  return `${padEnd(styled, nameWidth + 3)} ${c.dim(size.padStart(10))}  ${c.dim(date)}${extra}`;
}

export function headerLine(location: string): string {
  const cols = process.stdout.columns || 100;
  const loc = displayWidth(location) > cols - 6 ? `…${location.slice(-(cols - 8))}` : location;
  return c.path(loc);
}
