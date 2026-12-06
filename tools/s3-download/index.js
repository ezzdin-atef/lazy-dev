#!/usr/bin/env node
// Download files from any S3-compatible bucket (AWS S3, DigitalOcean Spaces, MinIO,
// Cloudflare R2, Backblaze B2, Wasabi, ...) into a local folder, keeping the bucket's
// folder structure. Run `s3-download --help` for usage.

import { mkdir, readdir, stat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Progress, spinner } from '../../shared/progress.js';
import { ask, askHidden, canPrompt, choose, closePrompts, confirm } from '../../shared/prompt.js';
import {
  PROVIDERS,
  accountFromEndpoint,
  detectProvider,
  downloadObject,
  explainError,
  isRetryable,
  listBuckets,
  listObjects,
  localPath,
  makeClient,
  normalizeEndpoint,
  parseSelection,
  providerById,
  regionFromEndpoint,
} from './lib/s3.js';
import { VERSION, c, fmtBytes, fmtDuration, fmtNum, log, plural, section, table } from '../../shared/util.js';

const HELP = `
Download files from an S3 bucket into a local folder, keeping the bucket's folders.
Works with AWS S3, DigitalOcean Spaces, MinIO, Cloudflare R2, Backblaze B2, Wasabi and
any other S3-compatible storage.

Usage:
  s3-download                            Interactive: asks for everything, lists the
                                         files and lets you pick what to download
  s3-download --out my-backup -y --bucket backups --endpoint <url> ...

Connection (flag / env):
  --provider <id>       aws | do | minio | r2 | b2 | wasabi | other  (interactive default)
  --endpoint <url>      S3_ENDPOINT        e.g. https://fra1.digitaloceanspaces.com,
                                           http://localhost:9000 (empty = AWS S3)
  --region <name>       S3_REGION          Default us-east-1 (R2: auto)
  --access-key <id>     S3_ACCESS_KEY_ID   (or AWS_ACCESS_KEY_ID)
  --secret-key <key>    S3_SECRET_ACCESS_KEY (or AWS_SECRET_ACCESS_KEY)
  --path-style          S3_FORCE_PATH_STYLE=true   bucket in the URL path (MinIO & co.)
  --bucket <name>       S3_BUCKET          Also accepts bucket/prefix
  --prefix <path>       S3_PREFIX          Only files under this folder

What to download:
  --out <folder>        S3_DOWNLOAD_DIR    Folder to download into (created if missing)
  --select <expr>       Which files, same syntax as the interactive question:
                          all          every file (default with -y)
                          3            file number 3 of the list
                          1,4-7        several numbers / ranges
                          latest       the newest file   (latest:3 = newest three)
                          *.sql.gz     files matching a pattern (or any text in the key)
  --list                Only list the files, download nothing
  --overwrite           Download again files that already exist with the same size
                        (default: skip them, so a re-run resumes)
  --jobs <n>            Files downloaded in parallel (default 4)
  -y, --yes             No questions: use flags/env only
  -h, --help            Show this help
`;

const OPTIONS = {
  provider: { type: 'string' },
  endpoint: { type: 'string' },
  region: { type: 'string' },
  'access-key': { type: 'string' },
  'secret-key': { type: 'string' },
  'path-style': { type: 'boolean' },
  bucket: { type: 'string' },
  prefix: { type: 'string' },
  out: { type: 'string' },
  select: { type: 'string' },
  list: { type: 'boolean' },
  overwrite: { type: 'boolean' },
  jobs: { type: 'string' },
  yes: { type: 'boolean', short: 'y' },
  help: { type: 'boolean', short: 'h' },
};

class UsageError extends Error {}

const parseBool = (v) => (v == null || v === '' ? undefined : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const s3url = (cfg) => `s3://${cfg.bucket}/${cfg.prefix ?? ''}`;
const where = (cfg) => (cfg.endpoint ? normalizeEndpoint(cfg.endpoint) : `AWS S3 (${cfg.region || 'us-east-1'})`);

// ---- configuration ----

function fromFlagsAndEnv(o) {
  const env = process.env;
  const endpoint = o.endpoint ?? env.S3_ENDPOINT ?? env.AWS_ENDPOINT_URL_S3 ?? env.AWS_ENDPOINT_URL;
  const provider = o.provider ?? detectProvider(endpoint);
  if (!providerById(provider)) throw new UsageError(`Unknown --provider "${provider}". Use one of: ${PROVIDERS.map((p) => p.id).join(', ')}`);
  const p = providerById(provider);
  let bucket = o.bucket ?? env.S3_BUCKET;
  let prefix = o.prefix ?? env.S3_PREFIX;
  if (bucket?.includes('/')) {
    // bucket/folder/sub -> bucket + prefix
    const [b, ...rest] = bucket.replace(/^s3:\/\//, '').split('/');
    bucket = b;
    prefix ??= rest.join('/');
  }
  return {
    provider,
    endpoint,
    region: o.region ?? env.S3_REGION ?? regionFromEndpoint(endpoint) ?? env.AWS_REGION ?? p.region,
    pathStyle: o['path-style'] || (parseBool(env.S3_FORCE_PATH_STYLE) ?? p.pathStyle),
    accessKeyId: o['access-key'] ?? env.S3_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID,
    secretAccessKey: o['secret-key'] ?? env.S3_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY,
    bucket,
    prefix: prefix || undefined,
  };
}

const validUrl = (v) => {
  try {
    new URL(normalizeEndpoint(v));
  } catch {
    return 'That does not look like a URL, e.g. https://s3.example.com or http://localhost:9000';
  }
};

async function askConnection(d) {
  section('Connection', 'Enter accepts the value in brackets');
  const defIdx = PROVIDERS.findIndex((p) => p.id === d.provider);
  const labels = PROVIDERS.map((p) => `${p.name}${p.note ? c.dim(`  (${p.note})`) : ''}`);
  const p = PROVIDERS[await choose('Where is the bucket?', labels, defIdx + 1)];
  const same = p.id === d.provider;
  const cfg = { provider: p.id, pathStyle: same ? d.pathStyle : p.pathStyle };

  if (p.accountId) {
    const account = await ask('Cloudflare account ID', {
      def: same ? accountFromEndpoint(d.endpoint) : undefined,
      validate: (v) => (/^[a-f0-9]{32}$/i.test(v) ? undefined : 'The account ID is 32 hex characters (R2 > Overview).'),
    });
    cfg.endpoint = p.endpointFor(null, account.toLowerCase());
    cfg.region = p.region;
  } else if (p.endpointFor) {
    cfg.region = await ask(`Region ${c.dim(`(${p.regionHint})`)}`, { def: same ? d.region : p.region });
    cfg.endpoint = p.endpointFor(cfg.region);
    console.log(`  ${c.dim('endpoint')} ${cfg.endpoint}`);
  } else if (p.id === 'aws') {
    cfg.region = await ask(`Region ${c.dim(`(${p.regionHint})`)}`, { def: same ? d.region : p.region });
    cfg.endpoint = undefined;
  } else {
    cfg.endpoint = normalizeEndpoint(
      await ask(`Endpoint URL ${c.dim(`(e.g. ${p.example})`)}`, { def: same ? d.endpoint : undefined, validate: validUrl }),
    );
    cfg.region = await ask('Region', { def: same ? d.region : p.region });
    if (p.id === 'other') cfg.pathStyle = await confirm('Use path-style URLs? (most self-hosted servers need it)', cfg.pathStyle ?? true);
  }

  section('Credentials');
  const isAws = p.id === 'aws';
  cfg.accessKeyId = await ask(`Access key ID${isAws ? c.dim(' (empty = use your AWS profile)') : ''}`, {
    def: d.accessKeyId,
    required: !isAws,
  });
  cfg.secretAccessKey = cfg.accessKeyId
    ? await askHidden('Secret access key', { def: d.accessKeyId === cfg.accessKeyId ? d.secretAccessKey : undefined, defLabel: 'keep saved one' })
    : undefined;

  section('Bucket');
  cfg.bucket = await pickBucket(cfg, d.bucket);
  cfg.prefix = (await ask(`Folder inside the bucket ${c.dim('(empty = whole bucket)')}`, { def: d.prefix, required: false })) || undefined;
  if (cfg.prefix && !cfg.prefix.endsWith('/') && !/\.[a-z0-9]+$/i.test(cfg.prefix)) {
    // "backups" should not also match "backups-old/": treat a plain name as a folder
    cfg.prefix += '/';
  }
  return cfg;
}

// Offer the account's buckets when the key may list them; otherwise ask for the name.
async function pickBucket(cfg, def) {
  const spin = spinner('Looking up buckets...');
  let buckets = [];
  try {
    buckets = await listBuckets(makeClient(cfg));
    spin.stop();
  } catch {
    spin.stop(); // scoped keys often cannot list buckets: just ask for the name
  }
  if (buckets.length) {
    const other = 'Another bucket (type its name)';
    const defIdx = Math.max(0, buckets.indexOf(def)) + 1;
    const i = await choose('Bucket', [...buckets, c.dim(other)], defIdx);
    if (i < buckets.length) return buckets[i];
  }
  return ask('Bucket name', { def });
}

// ---- listing ----

function fmtDate(d) {
  if (!d) return ''.padEnd(16);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function printList(files, prefix) {
  const MAX = 1000;
  const numW = String(files.length).length;
  const sizeW = Math.max(4, ...files.map((f) => fmtBytes(f.size).length));
  const newest = files.reduce((best, f) => ((f.modified?.getTime() ?? 0) > (best?.modified?.getTime() ?? -1) ? f : best), null);
  console.log(`  ${c.dim(`${'#'.padStart(numW)}  ${'Size'.padStart(sizeW)}  ${'Modified'.padEnd(16)}  Key`)}`);
  files.slice(0, MAX).forEach((f, i) => {
    const rel = prefix && f.key.startsWith(prefix) ? f.key.slice(prefix.length) : f.key;
    const cut = rel.lastIndexOf('/') + 1;
    const name = `${c.dim(rel.slice(0, cut))}${c.bold(rel.slice(cut))}`;
    const tag = files.length > 1 && f === newest ? c.green('  <- latest') : '';
    console.log(`  ${c.cyan(String(i + 1).padStart(numW))}  ${fmtBytes(f.size).padStart(sizeW)}  ${c.dim(fmtDate(f.modified))}  ${name}${tag}`);
  });
  if (files.length > MAX) console.log(c.dim(`  ... ${fmtNum(files.length - MAX)} more not shown (numbers still work; or use a pattern)`));
  const total = files.reduce((s, f) => s + f.size, 0);
  console.log(`\n  ${c.bold(plural(files.length, 'file'))}, ${c.bold(fmtBytes(total))}${prefix ? c.dim(`  in ${prefix}`) : ''}`);
}

async function askSelection(files) {
  console.log('');
  console.log(
    c.dim(
      `  Pick: ${c.cyan('all')} everything, ${c.cyan('3')} one file, ${c.cyan('1,4-7')} several, ` +
        `${c.cyan('latest')} newest, ${c.cyan('*.gz')} pattern`,
    ),
  );
  for (;;) {
    const answer = await ask('Which files to download?', { def: 'all', defLabel: 'all' });
    const sel = parseSelection(answer, files);
    if (sel.error) {
      console.log(`  ${c.yellow(sel.error)}`);
      continue;
    }
    return sel;
  }
}

// ---- download ----

async function buildPlan(files, outDir) {
  const plan = [];
  const unsafe = [];
  const clashes = [];
  const renamed = [];
  const seen = new Set();
  const caseless = process.platform === 'win32' || process.platform === 'darwin';
  for (const f of files) {
    const lp = localPath(outDir, f.key);
    if (!lp) {
      unsafe.push(f.key);
      continue;
    }
    const id = caseless ? lp.path.toLowerCase() : lp.path;
    if (seen.has(id)) {
      clashes.push(f.key);
      continue;
    }
    seen.add(id);
    if (lp.renamed) renamed.push(`${f.key} -> ${relative(outDir, lp.path)}`);
    const existing = await stat(lp.path).catch(() => null);
    plan.push({ ...f, dest: lp.path, existingSize: existing?.isFile() ? existing.size : null });
  }
  if (unsafe.length) log.warn(`Skipping ${plural(unsafe.length, 'key')} with ".." in the path: ${unsafe.slice(0, 3).join(', ')}`);
  if (clashes.length) log.warn(`Skipping ${plural(clashes.length, 'key')} that map to the same local file: ${clashes.slice(0, 3).join(', ')}`);
  if (renamed.length) {
    log.warn(`${plural(renamed.length, 'name')} changed to be valid on Windows:`);
    renamed.slice(0, 5).forEach((r) => log.detail(r));
  }
  return plan;
}

async function withRetry(fn, { attempts = 3, signal, onRetry }) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (signal.aborted || i >= attempts || !isRetryable(err)) throw err;
      onRetry?.(err, i);
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

async function downloadAll({ client, cfg, files, jobs }) {
  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  const progress = new Progress({ files: files.length, bytes: totalBytes });
  const controller = new AbortController();
  const result = { ok: [], failed: [], cancelled: false };
  const onSigint = () => {
    if (result.cancelled) process.exit(130);
    result.cancelled = true;
    controller.abort();
  };
  process.on('SIGINT', onSigint);

  let next = 0;
  const worker = async () => {
    while (!result.cancelled && next < files.length) {
      const f = files[next++];
      const started = Date.now();
      progress.start(f.key, f.key, f.size);
      try {
        await withRetry(
          () =>
            downloadObject(client, {
              bucket: cfg.bucket,
              key: f.key,
              size: f.size,
              modified: f.modified,
              dest: f.dest,
              signal: controller.signal,
              onBytes: (n) => progress.add(f.key, n),
            }),
          {
            signal: controller.signal,
            onRetry: (err, attempt) => {
              progress.reset(f.key);
              progress.log(`${c.yellow('retry')} ${f.key} ${c.dim(`(${explainError(err).message}, attempt ${attempt + 1}/3)`)}`);
            },
          },
        );
        result.ok.push(f);
        progress.end(f.key, `${c.green('   ok')} ${f.key} ${c.dim(`${fmtBytes(f.size)} in ${fmtDuration(Date.now() - started)}`)}`);
      } catch (err) {
        if (result.cancelled) {
          progress.end(f.key, null, { ok: false });
          break;
        }
        const { message, hint } = explainError(err, cfg);
        result.failed.push({ ...f, message });
        progress.end(f.key, `${c.red('error')} ${f.key}\n      ${c.dim(message)}${hint ? `\n      ${c.dim(hint)}` : ''}`, { ok: false });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, files.length) }, worker));
  progress.stop();
  process.off('SIGINT', onSigint);
  return result;
}

// ---- main ----

async function main() {
  try {
    process.loadEnvFile();
  } catch {
    /* no .env file */
  }
  let o;
  try {
    o = parseArgs({ options: OPTIONS, allowPositionals: false }).values;
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (o.help) {
    console.log(HELP);
    return 0;
  }
  const jobs = Number(o.jobs ?? 4);
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) throw new UsageError('--jobs must be a number from 1 to 32');

  const interactive = !o.yes && canPrompt();
  console.log(`\n${c.bold(c.cyan('s3-download'))} ${c.dim(`v${VERSION}`)}  ${c.dim('download files from any S3-compatible bucket')}`);

  // Connection: flags/env, or the wizard (which uses them as defaults).
  let cfg = fromFlagsAndEnv(o);
  const complete = cfg.bucket && (cfg.accessKeyId || cfg.provider === 'aws');
  if (interactive && !(o.bucket && complete)) cfg = await askConnection(cfg);
  if (!cfg.bucket) throw new UsageError('No bucket: pass --bucket or set S3_BUCKET');
  if (cfg.accessKeyId && !cfg.secretAccessKey) throw new UsageError('No secret key: pass --secret-key or set S3_SECRET_ACCESS_KEY');

  // List (with a "change settings" loop when the connection fails).
  let client;
  let listing;
  for (;;) {
    client = makeClient(cfg);
    section('Files', `${s3url(cfg)}  @ ${where(cfg)}`);
    const spin = spinner('Listing files...');
    try {
      listing = await listObjects(client, {
        bucket: cfg.bucket,
        prefix: cfg.prefix,
        onProgress: (n) => spin.update(`Listing files... ${fmtNum(n)} found`),
      });
      spin.stop();
      break;
    } catch (err) {
      spin.stop();
      const { message, hint } = explainError(err, cfg);
      log.error(`Could not list ${s3url(cfg)}: ${message}`);
      if (hint) log.detail(hint);
      if (!interactive || !(await confirm('Change the connection settings and try again?', true))) return 1;
      cfg = await askConnection(cfg);
    }
  }

  const { files, dirs } = listing;
  if (!files.length) {
    log.warn(`No files in ${s3url(cfg)}${cfg.prefix ? ' (check the folder/prefix)' : ''}.`);
    return 0;
  }
  printList(files, cfg.prefix);
  if (o.list) return 0;

  // What to download
  let sel;
  if (o.select) {
    sel = parseSelection(o.select, files);
    if (sel.error) throw new UsageError(`--select: ${sel.error}`);
  } else if (interactive) {
    sel = await askSelection(files);
  } else {
    sel = parseSelection('all', files);
  }
  const chosen = sel.indices.map((i) => files[i]);
  if (!sel.all) {
    console.log(`\n  ${c.bold('Selected')}`);
    chosen.slice(0, 15).forEach((f) => console.log(`  ${c.cyan('+')} ${f.key} ${c.dim(fmtBytes(f.size))}`));
    if (chosen.length > 15) console.log(c.dim(`    ... and ${chosen.length - 15} more`));
  }

  // Where to
  let out = o.out ?? process.env.S3_DOWNLOAD_DIR;
  if (interactive && !o.out) out = await ask('Download into folder', { def: out, validate: (v) => (/[<>"|?*]/.test(v) ? 'Not a valid folder name.' : undefined) });
  if (!out) throw new UsageError('No folder: pass --out <folder> or set S3_DOWNLOAD_DIR');
  const outDir = resolve(out);

  const plan = await buildPlan(chosen, outDir);
  const same = plan.filter((f) => f.existingSize === f.size);
  let overwrite = !!o.overwrite;
  if (same.length && !overwrite && interactive) {
    const i = await choose(`${plural(same.length, 'file')} already in the folder with the same size`, [
      'Skip them (resume)',
      'Download them again',
    ]);
    overwrite = i === 1;
  }
  const todo = overwrite ? plan : plan.filter((f) => f.existingSize !== f.size);
  const skipped = plan.length - todo.length;
  const replaced = todo.filter((f) => f.existingSize != null).length;
  const todoBytes = todo.reduce((s, f) => s + f.size, 0);

  section('Summary');
  const notEmpty = (await readdir(outDir).catch(() => [])).length > 0;
  table([
    ['From', `${s3url(cfg)}  ${c.dim(`@ ${where(cfg)}`)}`],
    ['Into', `${outDir}${notEmpty ? c.dim('  (exists)') : c.dim('  (new)')}`],
    ['Download', `${c.bold(plural(todo.length, 'file'))}, ${c.bold(fmtBytes(todoBytes))}${replaced ? c.yellow(`  (${replaced} replace a different local file)`) : ''}`],
    ...(skipped ? [['Skip', `${plural(skipped, 'file')} already downloaded`]] : []),
    ...(todo.length ? [['Parallel', `${Math.min(jobs, todo.length)} at a time`]] : []),
  ]);

  if (!todo.length) {
    log.ok('Everything is already downloaded.');
    return 0;
  }
  if (interactive && !(await confirm('Start the download?', true))) {
    console.log(c.yellow('Cancelled. Nothing was downloaded.'));
    return 0;
  }
  closePrompts(); // readline would otherwise swallow Ctrl+C during the download

  await mkdir(outDir, { recursive: true });
  if (sel.all) {
    // Empty "folders" in the bucket are kept as empty local folders.
    for (const d of dirs) {
      const lp = localPath(outDir, d.key);
      if (lp) await mkdir(lp.path, { recursive: true }).catch(() => {});
    }
  }

  section('Downloading', 'Ctrl+C to stop; run again to resume');
  const started = Date.now();
  const res = await downloadAll({ client, cfg, files: todo, jobs });
  const ms = Date.now() - started;
  const gotBytes = res.ok.reduce((s, f) => s + f.size, 0);

  section(res.cancelled ? 'Stopped' : res.failed.length ? 'Finished with errors' : 'Done');
  table([
    ['Downloaded', `${c.green(plural(res.ok.length, 'file'))}, ${fmtBytes(gotBytes)}`],
    ...(skipped ? [['Skipped', `${plural(skipped, 'file')} (already there)`]] : []),
    ...(res.failed.length ? [['Failed', c.red(plural(res.failed.length, 'file'))]] : []),
    ...(res.cancelled ? [['Left', `${plural(todo.length - res.ok.length - res.failed.length, 'file')} (run again to resume)`]] : []),
    ['Time', `${fmtDuration(ms)}${gotBytes ? c.dim(`  avg ${fmtBytes((gotBytes * 1000) / Math.max(ms, 1))}/s`) : ''}`],
    ['Folder', outDir],
  ]);
  if (res.failed.length) {
    console.log('');
    res.failed.forEach((f) => log.error(`${f.key}: ${f.message}`));
    log.detail('Run the same command again to retry only the missing files.');
  }
  if (res.cancelled) return 130;
  return res.failed.length ? 1 : 0;
}

main()
  .then((code) => {
    closePrompts();
    process.exitCode = code;
  })
  .catch((err) => {
    closePrompts();
    if (err instanceof UsageError) {
      log.error(err.message);
      log.detail('Run with --help for usage.');
      process.exitCode = 2;
    } else {
      log.error(err?.stack ?? String(err));
      process.exitCode = 1;
    }
  });
