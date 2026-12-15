import { createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { S3File } from '#shared/s3/client.ts';
import { SizeMismatchError } from '#shared/s3/errors.ts';

const WINDOWS_FORBIDDEN = /[<>:"\\|?*\x00-\x1f]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

function windowsSafeName(name: string): string {
  const safe = name.replace(WINDOWS_FORBIDDEN, '_').replace(/[. ]+$/, (end) => '_'.repeat(end.length));
  return WINDOWS_RESERVED.test(safe) ? `_${safe}` : safe;
}

/** Where a key goes below the folder. Null for keys that would leave it (".."). */
export function localPath(folder: string, key: string, platform = process.platform): string | null {
  const parts = key.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '.' || p === '..')) return null;
  return path.join(folder, ...(platform === 'win32' ? parts.map(windowsSafeName) : parts));
}

export interface PlannedDownload extends S3File {
  target: string;
  /** Size of the file that is already at the target. */
  existingSize: number | undefined;
}

export interface DownloadPlan {
  downloads: PlannedDownload[];
  /** Keys with ".." in the path. */
  unsafe: string[];
  /** Keys that would overwrite another file of this download. */
  clashes: string[];
  /** Files whose name had to change to be valid on this computer. */
  renamed: Array<{ key: string; target: string }>;
}

export async function planDownloads(files: S3File[], folder: string): Promise<DownloadPlan> {
  const plan: DownloadPlan = { downloads: [], unsafe: [], clashes: [], renamed: [] };
  const taken = new Set<string>();
  const ignoresCase = process.platform === 'win32' || process.platform === 'darwin';
  for (const file of files) {
    const target = localPath(folder, file.key);
    if (!target) {
      plan.unsafe.push(file.key);
      continue;
    }
    const id = ignoresCase ? target.toLowerCase() : target;
    if (taken.has(id)) {
      plan.clashes.push(file.key);
      continue;
    }
    taken.add(id);
    if (target !== path.join(folder, ...file.key.split('/').filter(Boolean)))
      plan.renamed.push({ key: file.key, target });
    const existing = await stat(target).catch(() => null);
    plan.downloads.push({ ...file, target, existingSize: existing?.isFile() ? existing.size : undefined });
  }
  return plan;
}

/** Download to <target>.part, check the size, then move it into place. Keeps the date of the bucket. */
export async function downloadFile(
  client: S3Client,
  bucket: string,
  file: PlannedDownload,
  io: { signal: AbortSignal; onBytes: (bytes: number) => void },
): Promise<void> {
  await mkdir(path.dirname(file.target), { recursive: true });
  const part = `${file.target}.part`;
  try {
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: file.key }), { abortSignal: io.signal });
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        io.onBytes(chunk.length);
        done(null, chunk);
      },
    });
    await pipeline(res.Body as Readable, counter, createWriteStream(part), { signal: io.signal });
    const { size } = await stat(part);
    if (size !== file.size) throw new SizeMismatchError(file.size, size);
    await rename(part, file.target);
  } catch (err) {
    await unlink(part).catch(() => undefined);
    throw err;
  }
  if (file.modified) await utimes(file.target, file.modified, file.modified).catch(() => undefined);
}
