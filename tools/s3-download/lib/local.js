// Download-only helpers: stream an object to disk, map keys to local paths, parse the
// "which files" answer.

import { GetObjectCommand } from '@aws-sdk/client-s3';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Stream one object to <dest>.part, check its size, then move it into place.
export async function downloadObject(client, { bucket, key, size, modified, dest, signal, onBytes }) {
  await mkdir(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  try {
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
    const counter = new Transform({
      transform(chunk, _enc, done) {
        onBytes?.(chunk.length);
        done(null, chunk);
      },
    });
    await pipeline(res.Body, counter, createWriteStream(part), { signal });
    const got = (await stat(part)).size;
    if (size != null && got !== size) {
      const err = new Error(`Size mismatch: expected ${size} bytes, got ${got}`);
      err.name = 'SizeMismatch';
      throw err;
    }
    await rename(part, dest);
  } catch (err) {
    await unlink(part).catch(() => {});
    throw err;
  }
  if (modified) await utimes(dest, modified, modified).catch(() => {}); // keep the bucket's timestamp
}

// ---- local paths ----

const WIN_BAD = /[<>:"\\|?*\x00-\x1f]/g;
const WIN_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

// Map an object key to a path under outDir, keeping its folders.
// Returns null for keys that would escape the folder ("..").
export function localPath(outDir, key) {
  const parts = key.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '.' || p === '..')) return null;
  let renamed = false;
  const safe = parts.map((p) => {
    if (process.platform !== 'win32') return p;
    let s = p.replace(WIN_BAD, '_').replace(/[. ]+$/, (m) => '_'.repeat(m.length));
    if (WIN_RESERVED.test(s)) s = `_${s}`;
    if (s !== p) renamed = true;
    return s;
  });
  return { path: join(outDir, ...safe), renamed };
}

// ---- selection ----

const globToRegex = (glob) =>
  new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');

// Parse what the user typed to pick files from the numbered list:
//   all | 3 | 1,4-7 | latest | latest:3 | *.sql.gz | some-text
// Returns { indices } (in list order) or { error }.
export function parseSelection(input, files) {
  const text = String(input ?? '').trim();
  if (!text || /^(a|all|\*)$/i.test(text)) return { indices: files.map((_, i) => i), all: true };
  const picked = new Set();
  for (const token of text.split(/[\s,]+/).filter(Boolean)) {
    let m;
    if (/^(a|all)$/i.test(token)) files.forEach((_, i) => picked.add(i));
    else if ((m = token.match(/^(?:latest|newest)(?::(\d+))?$/i))) {
      const n = Number(m[1] ?? 1);
      files
        .map((f, i) => [f.modified?.getTime() ?? 0, i])
        .sort((a, b) => b[0] - a[0])
        .slice(0, n)
        .forEach(([, i]) => picked.add(i));
    } else if ((m = token.match(/^(\d+)(?:-(\d+))?$/))) {
      const from = Number(m[1]);
      const to = Number(m[2] ?? m[1]);
      for (const n of [from, to])
        if (n < 1 || n > files.length) return { error: `${n} is not in the list (1-${files.length}).` };
      for (let n = Math.min(from, to); n <= Math.max(from, to); n++) picked.add(n - 1);
    } else {
      // Pattern (*, ?) against the key or file name; plain text = "key contains"
      const re = /[*?]/.test(token) ? globToRegex(token) : null;
      const needle = token.toLowerCase();
      let matched = 0;
      files.forEach((f, i) => {
        const hit = re ? re.test(f.key) || re.test(f.key.split('/').pop()) : f.key.toLowerCase().includes(needle);
        if (hit) {
          picked.add(i);
          matched++;
        }
      });
      if (!matched) return { error: `Nothing matches "${token}".` };
    }
  }
  const indices = [...picked].sort((a, b) => a - b);
  return { indices, all: indices.length === files.length };
}
