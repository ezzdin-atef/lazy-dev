// Copy one object between two S3-compatible servers (e.g. DigitalOcean Spaces -> Cloudflare R2).
// Different servers: stream GetObject straight into a (multipart) upload, nothing touches disk.
// Same server and keys: a server-side CopyObject, so no bytes go through this machine.

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Transform } from 'node:stream';
import { normalizeEndpoint } from '../../../shared/s3.js';

const MB = 1024 * 1024;
const GB = 1024 * MB;

// S3 allows 10,000 parts; R2 wants equal-sized parts. 8 MB covers files up to ~70 GB,
// bigger files get bigger parts.
export const partSizeFor = (size) => Math.max(8 * MB, Math.ceil((size || 0) / 9000 / MB) * MB);

// Server-side copy works only when one key can read the source and write the target.
export const sameServer = (a, b) =>
  normalizeEndpoint(a.endpoint) === normalizeEndpoint(b.endpoint) &&
  (a.endpoint || a.region === b.region) &&
  a.accessKeyId === b.accessKeyId &&
  a.secretAccessKey === b.secretAccessKey;

const copySource = (bucket, key) => `${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;

// Headers worth keeping on the copy (ACLs are left out: R2 and many others reject them).
const KEEP = ['ContentType', 'CacheControl', 'ContentDisposition', 'ContentEncoding', 'ContentLanguage', 'Metadata'];

// item: { key, dstKey, size }. Resolves once the target has the object with the right size.
export async function copyObject({ src, dst, srcBucket, dstBucket, item, serverSide, signal, onBytes }) {
  if (serverSide && item.size < 5 * GB) {
    await dst.send(
      new CopyObjectCommand({ Bucket: dstBucket, Key: item.dstKey, CopySource: copySource(srcBucket, item.key), MetadataDirective: 'COPY' }),
      { abortSignal: signal },
    );
    onBytes?.(item.size);
  } else {
    const res = await src.send(new GetObjectCommand({ Bucket: srcBucket, Key: item.key }), { abortSignal: signal });
    const counter = new Transform({
      transform(chunk, _enc, done) {
        onBytes?.(chunk.length);
        done(null, chunk);
      },
    });
    res.Body.on('error', (err) => counter.destroy(err));
    res.Body.pipe(counter);

    const params = { Bucket: dstBucket, Key: item.dstKey, Body: counter };
    for (const k of KEEP) if (res[k] != null && !(k === 'Metadata' && !Object.keys(res[k]).length)) params[k] = res[k];

    const upload = new Upload({ client: dst, params, partSize: partSizeFor(item.size), queueSize: 4, leavePartsOnError: false });
    const onAbort = () => {
      res.Body.destroy?.();
      upload.abort().catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await upload.done();
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  const head = await dst.send(new HeadObjectCommand({ Bucket: dstBucket, Key: item.dstKey }), { abortSignal: signal });
  const got = Number(head.ContentLength ?? -1);
  if (got !== item.size) {
    const err = new Error(`Size mismatch on target: expected ${item.size} bytes, got ${got}`);
    err.name = 'SizeMismatch';
    throw err;
  }
}

// Empty "folder" marker (key ending in /).
export const putFolder = (dst, bucket, key) => dst.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: Buffer.alloc(0), ContentLength: 0 }));

export const deleteObject = (client, bucket, key) => client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));

// ---- selection without the picker (--include / --exclude) ----

// * = within one folder, ** = across folders ("db/**/x" also matches "db/x"), ? = one character.
const globToRegex = (glob) => {
  const body = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0001')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0001/g, '(?:.*/)?')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${body}$`, 'i');
};

// "logs/" = a folder (anything under it), "*.gz" = a file name, "db/**/*.sql" = a path.
// Plain text without wildcards matches any key containing it.
export function matcher(pattern) {
  const p = pattern.trim().replace(/^\/+/, '');
  if (p.endsWith('/')) return (rel) => rel.toLowerCase().startsWith(p.toLowerCase());
  if (!/[*?]/.test(p)) return (rel) => rel.toLowerCase().includes(p.toLowerCase());
  const re = globToRegex(p);
  return p.includes('/') ? (rel) => re.test(rel) : (rel) => re.test(rel.split('/').pop());
}

export function filterKeys(rels, { include = [], exclude = [] }) {
  const inc = include.map(matcher);
  const exc = exclude.map(matcher);
  const out = [];
  rels.forEach((rel, i) => {
    if (inc.length && !inc.some((m) => m(rel))) return;
    if (exc.some((m) => m(rel))) return;
    out.push(i);
  });
  return out;
}
