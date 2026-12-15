import { AppError } from '#shared/errors.ts';
import type { S3File } from '#shared/s3/client.ts';

const globToRegex = (glob: string): RegExp =>
  new RegExp(
    `^${glob
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`,
    'i',
  );

const fileName = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

function matchText(token: string): (key: string) => boolean {
  if (!/[*?]/.test(token)) return (key) => key.toLowerCase().includes(token.toLowerCase());
  const pattern = globToRegex(token);
  return (key) => pattern.test(key) || pattern.test(fileName(key));
}

/** Positions of the newest files. */
function newest(files: S3File[], count: number): number[] {
  return files
    .map((file, index) => ({ index, time: file.modified?.getTime() ?? 0 }))
    .sort((a, b) => b.time - a.time)
    .slice(0, count)
    .map((f) => f.index);
}

function selectToken(token: string, files: S3File[]): number[] {
  if (/^(a|all|\*)$/i.test(token)) return files.map((_, i) => i);

  const latest = /^(?:latest|newest)(?::(\d+))?$/i.exec(token);
  if (latest) return newest(files, Number(latest[1] ?? 1));

  const range = /^(\d+)(?:-(\d+))?$/.exec(token);
  if (range) {
    const bounds = [Number(range[1]), Number(range[2] ?? range[1])] as const;
    const outside = bounds.find((n) => n < 1 || n > files.length);
    if (outside !== undefined) throw new AppError('USAGE', `${outside} is not in the list (1-${files.length}).`);
    const first = Math.min(...bounds);
    return Array.from({ length: Math.max(...bounds) - first + 1 }, (_, i) => first - 1 + i);
  }

  const matches = matchText(token);
  const found = files.flatMap((file, i) => (matches(file.key) ? [i] : []));
  if (!found.length) throw new AppError('USAGE', `Nothing matches "${token}".`);
  return found;
}

/**
 * Files chosen with text: all | latest | latest:3 | 3 | 1,4-7 | *.sql.gz | some-text.
 * Several can be combined with commas or spaces. Keeps the order of the list.
 */
export function selectFiles(input: string, files: S3File[]): S3File[] {
  const tokens = input.split(/[\s,]+/).filter(Boolean);
  const picked = new Set((tokens.length ? tokens : ['all']).flatMap((token) => selectToken(token, files)));
  return files.filter((_, i) => picked.has(i));
}
