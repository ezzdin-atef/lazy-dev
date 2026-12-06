// S3 helpers that work with any S3-compatible service: AWS S3, DigitalOcean Spaces, MinIO,
// Cloudflare R2, Backblaze B2, Wasabi, Hetzner, Scaleway, Garage, Ceph, ...

import { GetObjectCommand, ListBucketsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// endpointFor(region, accountId) builds the endpoint; providers without it ask for a URL.
export const PROVIDERS = [
  { id: 'aws', name: 'Amazon S3', region: 'us-east-1', regionHint: 'e.g. us-east-1, eu-central-1', pathStyle: false },
  {
    id: 'do',
    name: 'DigitalOcean Spaces',
    region: 'nyc3',
    regionHint: 'nyc3, sfo3, ams3, fra1, lon1, sgp1, syd1, ...',
    endpointFor: (r) => `https://${r}.digitaloceanspaces.com`,
    pathStyle: false,
  },
  { id: 'minio', name: 'MinIO', note: 'self-hosted, e.g. on Coolify', example: 'http://localhost:9000', region: 'us-east-1', pathStyle: true },
  {
    id: 'r2',
    name: 'Cloudflare R2',
    region: 'auto',
    accountId: true,
    endpointFor: (_, account) => `https://${account}.r2.cloudflarestorage.com`,
    pathStyle: true,
  },
  {
    id: 'b2',
    name: 'Backblaze B2',
    region: 'us-west-004',
    regionHint: 'the part after "s3." in your endpoint',
    endpointFor: (r) => `https://s3.${r}.backblazeb2.com`,
    pathStyle: false,
  },
  { id: 'wasabi', name: 'Wasabi', region: 'us-east-1', regionHint: 'e.g. us-east-1, eu-central-1', endpointFor: (r) => `https://s3.${r}.wasabisys.com`, pathStyle: false },
  {
    id: 'other',
    name: 'Other S3-compatible',
    note: 'Hetzner, Scaleway, Linode, OVH, Garage, Ceph, ...',
    example: 'https://s3.example.com',
    region: 'us-east-1',
    pathStyle: true,
  },
];

export const providerById = (id) => PROVIDERS.find((p) => p.id === id);

export function detectProvider(endpoint) {
  if (!endpoint) return 'aws';
  const host = hostOf(endpoint);
  if (host.endsWith('amazonaws.com')) return 'aws';
  if (host.endsWith('digitaloceanspaces.com')) return 'do';
  if (host.endsWith('r2.cloudflarestorage.com')) return 'r2';
  if (host.endsWith('backblazeb2.com')) return 'b2';
  if (host.endsWith('wasabisys.com')) return 'wasabi';
  if (/minio/i.test(host) || /^(localhost|127\.|10\.|192\.168\.)/.test(host) || /:9000$/.test(endpoint.replace(/\/+$/, ''))) return 'minio';
  return 'other';
}

// Region baked into well-known endpoints, e.g. fra1 from https://fra1.digitaloceanspaces.com
export function regionFromEndpoint(endpoint) {
  const host = hostOf(endpoint);
  return (
    host.match(/^([a-z0-9-]+)\.digitaloceanspaces\.com$/)?.[1] ??
    host.match(/^s3\.([a-z0-9-]+)\.(?:backblazeb2|wasabisys)\.com$/)?.[1] ??
    host.match(/^s3[.-]([a-z0-9-]+)\.amazonaws\.com$/)?.[1]
  );
}

export const accountFromEndpoint = (endpoint) => hostOf(endpoint).match(/^([a-f0-9]{32})\.r2\.cloudflarestorage\.com$/)?.[1];

function hostOf(endpoint) {
  try {
    return new URL(normalizeEndpoint(endpoint)).host.toLowerCase();
  } catch {
    return '';
  }
}

export function normalizeEndpoint(endpoint) {
  if (!endpoint) return undefined;
  const e = endpoint.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(e)) return e;
  // No scheme: local/private addresses are usually plain HTTP (MinIO), everything else HTTPS.
  const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[^/.:]+(:\d+)?$|[^/]*\.(local|lan|internal)(:\d+)?$)/i.test(e);
  return `${local ? 'http' : 'https'}://${e}`;
}

export function makeClient({ endpoint, region, pathStyle, accessKeyId, secretAccessKey }) {
  endpoint = normalizeEndpoint(endpoint);
  let signingRegion = region || 'us-east-1';
  // Spaces signs requests as us-east-1; the datacenter is in the endpoint.
  if (endpoint && hostOf(endpoint).endsWith('digitaloceanspaces.com')) signingRegion = 'us-east-1';
  return new S3Client({
    region: signingRegion,
    endpoint,
    forcePathStyle: !!pathStyle,
    credentials: accessKeyId ? { accessKeyId, secretAccessKey: secretAccessKey ?? '' } : undefined,
    // Newer SDKs add CRC checksums by default, which many S3-compatible servers reject.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 4,
  });
}

export async function listBuckets(client) {
  const res = await client.send(new ListBucketsCommand({}));
  return (res.Buckets ?? []).map((b) => b.Name).sort();
}

// Returns { files, dirs }: files are real objects, dirs are empty "folder" marker keys (ending in /).
export async function listObjects(client, { bucket, prefix, onProgress }) {
  const files = [];
  const dirs = [];
  let token;
  do {
    const res = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix || undefined, ContinuationToken: token, MaxKeys: 1000 }),
    );
    for (const o of res.Contents ?? []) {
      const item = { key: o.Key, size: Number(o.Size ?? 0), modified: o.LastModified ? new Date(o.LastModified) : null };
      if (item.key.endsWith('/') && item.size === 0) dirs.push(item);
      else files.push(item);
    }
    onProgress?.(files.length);
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { files, dirs };
}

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

export function isRetryable(err) {
  if (err?.name === 'AbortError') return false;
  const status = err?.$metadata?.httpStatusCode;
  if (status) return status >= 500 || status === 408 || status === 429;
  return true; // no HTTP status: a network error or a cut-off stream
}

const HINTS = {
  InvalidAccessKeyId: 'The access key is not known here. Check the key and that the provider/endpoint is right.',
  SignatureDoesNotMatch: 'The secret key is wrong, or the region does not match the endpoint.',
  NoSuchBucket: 'No bucket with this name at this endpoint. Check the spelling and the region/endpoint.',
  AccessDenied: 'The key may not list/read this bucket (it needs s3:ListBucket and s3:GetObject).',
  Forbidden: 'The key may not list/read this bucket (it needs s3:ListBucket and s3:GetObject).',
  PermanentRedirect: 'The bucket lives in another region. Set the right region.',
  AuthorizationHeaderMalformed: 'The region does not match the bucket. Set the right region.',
  NoSuchKey: 'The file was deleted from the bucket after it was listed.',
  SizeMismatch: 'The download was cut short. Run the command again to retry.',
};

// A readable message plus a hint on how to fix it.
export function explainError(err, { endpoint, pathStyle } = {}) {
  const name = err?.name ?? '';
  const code = err?.code ?? err?.cause?.code ?? '';
  const status = err?.$metadata?.httpStatusCode;
  let message = err?.message || '';
  if (!message || message === 'UnknownError' || message === name) message = `${name || 'Error'}${status ? ` (HTTP ${status})` : ''}`;
  if (code && !message.includes(code)) message += ` (${code})`;

  let hint = HINTS[name];
  if (!hint && ['ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    hint = `Cannot resolve the endpoint host${endpoint ? ` of ${endpoint}` : ''}. Check the URL and your network.`;
    if (endpoint && !pathStyle) hint += ' Self-hosted servers usually need --path-style.';
  }
  if (!hint && code === 'ECONNREFUSED') hint = 'Nothing answered at the endpoint. Is the server running and the port right?';
  if (!hint && ['ETIMEDOUT', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(code)) hint = 'The connection dropped or timed out. Check the endpoint and your network.';
  if (!hint && (code === 'EPROTO' || /wrong version number/i.test(message)))
    hint = 'The server speaks plain HTTP: use an http:// endpoint.';
  if (!hint && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code))
    hint = 'The server TLS certificate is not trusted. Use http:// for a local server, or set NODE_EXTRA_CA_CERTS to its CA file.';
  if (!hint && status === 403) hint = HINTS.AccessDenied;
  if (!hint && status === 301) hint = HINTS.PermanentRedirect;
  if (!hint && status === 404) hint = 'Not found: check the bucket name and the endpoint.';
  if (!hint && status === 400 && endpoint && !pathStyle) hint = 'Self-hosted servers usually need path-style URLs: add --path-style.';
  return { message, hint };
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
