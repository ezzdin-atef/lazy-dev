#!/usr/bin/env node
// Copy or move files from one S3-compatible bucket to another, across providers
// (e.g. DigitalOcean Spaces -> Cloudflare R2). Pick files in a folder tree, keep the folder
// structure, resume on re-run. Run `s3-transfer --help` for usage.

import { parseArgs } from 'node:util';
import { Progress, spinner } from '../../shared/progress.js';
import { canPrompt, choose, closePrompts, confirm } from '../../shared/prompt.js';
import { ConnectionError, askConnection, connectionFromFlagsAndEnv, connectionOptions, isComplete } from '../../shared/s3-connect.js';
import { explainError, listObjects, makeClient, s3url, where, withRetry } from '../../shared/s3.js';
import { treeSelect } from '../../shared/tree-select.js';
import { VERSION, c, fmtBytes, fmtDuration, fmtNum, log, plural, section, table } from '../../shared/util.js';
import { copyObject, deleteObject, filterKeys, putFolder, sameServer } from './lib/copy.js';

const HELP = `
Copy or move files between two S3-compatible buckets, on the same or different providers
(AWS S3, DigitalOcean Spaces, Cloudflare R2, MinIO, Backblaze B2, Wasabi, ...).
Files stream from source to target; nothing is stored on this machine.

Usage:
  s3-transfer                 Interactive: asks for both connections, then opens a
                              folder tree to pick files (all selected; deselect what to skip)
  s3-transfer -y --from-endpoint https://fra1.digitaloceanspaces.com --from-bucket old \\
      --to-provider r2 --to-endpoint https://<account>.r2.cloudflarestorage.com --to-bucket new

Source (flag / env)                         Target (flag / env)
  --from-provider <id>   FROM_S3_PROVIDER     --to-provider <id>   TO_S3_PROVIDER
  --from-endpoint <url>  FROM_S3_ENDPOINT     --to-endpoint <url>  TO_S3_ENDPOINT
  --from-region <name>   FROM_S3_REGION       --to-region <name>   TO_S3_REGION
  --from-access-key <id> FROM_S3_ACCESS_KEY_ID      --to-access-key <id>  TO_S3_ACCESS_KEY_ID
  --from-secret-key <k>  FROM_S3_SECRET_ACCESS_KEY  --to-secret-key <k>   TO_S3_SECRET_ACCESS_KEY
  --from-path-style      FROM_S3_FORCE_PATH_STYLE   --to-path-style       TO_S3_FORCE_PATH_STYLE
  --from-bucket <name>   FROM_S3_BUCKET       --to-bucket <name>   TO_S3_BUCKET  (bucket/folder works)
  --from-prefix <dir>    FROM_S3_PREFIX       --to-prefix <dir>    TO_S3_PREFIX
  Providers: aws | do | minio | r2 | b2 | wasabi | other

  Keys keep their path below the source folder: from "db/" to "backup/",
  db/2026/x.sql becomes backup/2026/x.sql.

What to copy (without the picker):
  --include <pattern>   Only matching files (repeatable)
  --exclude <pattern>   Skip matching files (repeatable)
                          logs/        a folder          *.gz         a file name
                          db/**/*.sql  a path            2026-12      any key containing it

Options:
  --move                Delete each file from the source after it is verified on the target
  --overwrite           Copy files that already exist on the target with the same size
                        (default: skip them, so a re-run resumes)
  --dry-run             Show what would be copied, change nothing
  --jobs <n>            Files copied in parallel (default 4)
  -y, --yes             No questions: use flags/env only
  -h, --help            Show this help
`;

const OPTIONS = {
  ...connectionOptions('from-'),
  ...connectionOptions('to-'),
  include: { type: 'string', multiple: true },
  exclude: { type: 'string', multiple: true },
  move: { type: 'boolean' },
  overwrite: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  jobs: { type: 'string' },
  yes: { type: 'boolean', short: 'y' },
  help: { type: 'boolean', short: 'h' },
};

class UsageError extends Error {}

const side = (cfg) => `${s3url(cfg)}  ${c.dim(`@ ${where(cfg)}`)}`;

// Connect and list; on failure offer to change the settings (interactive) and try again.
async function connectAndList(cfg, { label, write, interactive }) {
  for (;;) {
    const client = makeClient(cfg);
    const spin = spinner(`Listing ${label.toLowerCase()} ${s3url(cfg)} ...`);
    try {
      const listing = await listObjects(client, {
        bucket: cfg.bucket,
        prefix: cfg.prefix,
        onProgress: (n) => spin.update(`Listing ${label.toLowerCase()} ${s3url(cfg)} ... ${fmtNum(n)} files`),
      });
      spin.stop();
      const bytes = listing.files.reduce((s, f) => s + f.size, 0);
      log.ok(`${label}: ${side(cfg)}  ${c.dim(`${plural(listing.files.length, 'file')}, ${fmtBytes(bytes)}`)}`);
      return { cfg, client, listing };
    } catch (err) {
      spin.stop();
      const { message, hint } = explainError(err, cfg);
      log.error(`${label}: could not list ${s3url(cfg)}: ${message}`);
      if (hint) log.detail(hint);
      if (!interactive || !(await confirm(`Change the ${label.toLowerCase()} settings and try again?`, true))) return null;
      cfg = await askConnection(cfg, { label, write });
    }
  }
}

async function getConnection(o, { flag, env, label, write, interactive }) {
  let cfg = connectionFromFlagsAndEnv(o, { prefix: flag, envPrefix: env, awsEnv: false, folder: true });
  if (interactive && !(o[`${flag}bucket`] && isComplete(cfg))) cfg = await askConnection(cfg, { label, write });
  if (!cfg.bucket) throw new UsageError(`No ${label.toLowerCase()} bucket: pass --${flag}bucket or set ${env}BUCKET`);
  if (cfg.accessKeyId && !cfg.secretAccessKey)
    throw new UsageError(`No ${label.toLowerCase()} secret key: pass --${flag}secret-key or set ${env}SECRET_ACCESS_KEY`);
  return cfg;
}

async function pickFiles(files, rels, { src, dst }) {
  for (;;) {
    const items = files.map((f, i) => ({ path: rels[i], size: f.size, modified: f.modified }));
    const picked = await treeSelect(items, { title: 'Select files to transfer', subtitle: `${s3url(src)} -> ${s3url(dst)}` });
    if (picked === null) return null;
    if (picked.length) return picked;
    log.warn('Nothing selected.');
    if (!(await confirm('Pick again?', true))) return null;
  }
}

async function transferAll({ todo, src, dst, jobs, move, serverSide }) {
  const progress = new Progress({ files: todo.length, bytes: todo.reduce((s, f) => s + f.size, 0) });
  const controller = new AbortController();
  const result = { ok: [], failed: [], deleted: 0, deleteFailed: [], cancelled: false };
  const onSigint = () => {
    if (result.cancelled) process.exit(130);
    result.cancelled = true;
    controller.abort();
  };
  process.on('SIGINT', onSigint);

  let next = 0;
  const worker = async () => {
    while (!result.cancelled && next < todo.length) {
      const f = todo[next++];
      const started = Date.now();
      progress.start(f.key, f.rel, f.size);
      try {
        await withRetry(
          () =>
            copyObject({
              src: src.client,
              dst: dst.client,
              srcBucket: src.cfg.bucket,
              dstBucket: dst.cfg.bucket,
              item: f,
              serverSide,
              signal: controller.signal,
              onBytes: (n) => progress.add(f.key, n),
            }),
          {
            signal: controller.signal,
            onRetry: (err, attempt) => {
              progress.reset(f.key);
              progress.log(`${c.yellow('retry')} ${f.rel} ${c.dim(`(${explainError(err).message}, attempt ${attempt + 1}/3)`)}`);
            },
          },
        );
        result.ok.push(f);
        let note = '';
        if (move) {
          try {
            await withRetry(() => deleteObject(src.client, src.cfg.bucket, f.key), { signal: controller.signal });
            result.deleted++;
            note = c.dim(' (moved)');
          } catch (err) {
            result.deleteFailed.push({ ...f, message: explainError(err, src.cfg).message });
            note = c.yellow(' (copied, but could not delete from source)');
          }
        }
        progress.end(f.key, `${c.green('   ok')} ${f.rel} ${c.dim(`${fmtBytes(f.size)} in ${fmtDuration(Date.now() - started)}`)}${note}`);
      } catch (err) {
        if (result.cancelled) {
          progress.end(f.key, null, { ok: false });
          break;
        }
        const { message, hint } = explainError(err, dst.cfg);
        result.failed.push({ ...f, message });
        progress.end(f.key, `${c.red('error')} ${f.rel}\n      ${c.dim(message)}${hint ? `\n      ${c.dim(hint)}` : ''}`, { ok: false });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, todo.length) }, worker));
  progress.stop();
  process.off('SIGINT', onSigint);
  return result;
}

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
  console.log(`\n${c.bold(c.cyan('s3-transfer'))} ${c.dim(`v${VERSION}`)}  ${c.dim('copy or move files between S3-compatible buckets')}`);

  // Both connections first, so a typo shows up before any picking.
  const srcCfg = await getConnection(o, { flag: 'from-', env: 'FROM_S3_', label: 'Source', write: false, interactive });
  const dstCfg = await getConnection(o, { flag: 'to-', env: 'TO_S3_', label: 'Target', write: true, interactive });

  section('Listing');
  const src = await connectAndList(srcCfg, { label: 'Source', write: false, interactive });
  if (!src) return 1;
  const dst = await connectAndList(dstCfg, { label: 'Target', write: true, interactive });
  if (!dst) return 1;

  const same = sameServer(src.cfg, dst.cfg);
  if (same && src.cfg.bucket === dst.cfg.bucket && (src.cfg.prefix ?? '') === (dst.cfg.prefix ?? ''))
    throw new UsageError('Source and target are the same bucket and folder.');

  const files = src.listing.files;
  if (!files.length) {
    log.warn(`No files in ${s3url(src.cfg)}${src.cfg.prefix ? ' (check the folder)' : ''}.`);
    return 0;
  }
  const srcPrefix = src.cfg.prefix ?? '';
  const dstPrefix = dst.cfg.prefix ?? '';
  const rels = files.map((f) => (f.key.startsWith(srcPrefix) ? f.key.slice(srcPrefix.length) : f.key));

  // What to copy
  let indexes;
  const filtered = o.include?.length || o.exclude?.length;
  if (filtered) {
    indexes = filterKeys(rels, { include: o.include ?? [], exclude: o.exclude ?? [] });
    if (!indexes.length) throw new UsageError('--include/--exclude matched no files.');
  } else if (interactive) {
    indexes = await pickFiles(files, rels, { src: src.cfg, dst: dst.cfg });
    if (!indexes) {
      console.log(c.yellow('Cancelled. Nothing was copied.'));
      return 0;
    }
  } else {
    indexes = files.map((_, i) => i);
  }
  const all = indexes.length === files.length;

  const existing = new Map([...dst.listing.files, ...dst.listing.dirs].map((f) => [f.key, f.size]));
  const plan = indexes.map((i) => {
    const f = files[i];
    const dstKey = dstPrefix + rels[i];
    return { ...f, rel: rels[i], dstKey, existingSize: existing.get(dstKey) ?? null };
  });
  const selBytes = plan.reduce((s, f) => s + f.size, 0);
  log.info(`Selected ${c.bold(plural(plan.length, 'file'))}, ${c.bold(fmtBytes(selBytes))}${all ? c.dim('  (everything)') : c.dim(`  of ${fmtNum(files.length)}`)}`);

  // Already on the target?
  const identical = plan.filter((f) => f.existingSize === f.size);
  let overwrite = !!o.overwrite;
  if (identical.length && !overwrite && interactive) {
    const i = await choose(`${plural(identical.length, 'file')} already on the target with the same size`, [
      'Skip them (resume)',
      'Copy them again',
    ]);
    overwrite = i === 1;
  }
  const todo = overwrite ? plan : plan.filter((f) => f.existingSize !== f.size);
  const skipped = plan.length - todo.length;
  const replaced = todo.filter((f) => f.existingSize != null).length;
  const todoBytes = todo.reduce((s, f) => s + f.size, 0);

  // Copy or move
  let move = !!o.move;
  if (interactive && !o.move && todo.length) {
    const i = await choose('Copy or move?', [
      'Copy  (source stays as it is)',
      'Move  (delete each file from the source once it is verified on the target)',
    ]);
    move = i === 1;
  }

  const markers = all ? src.listing.dirs.map((d) => dstPrefix + d.key.slice(srcPrefix.length)).filter((k) => k && !existing.has(k)) : [];

  section(o['dry-run'] ? 'Dry run' : 'Summary');
  table([
    ['From', side(src.cfg)],
    ['To', side(dst.cfg)],
    [
      move ? 'Move' : 'Copy',
      `${c.bold(plural(todo.length, 'file'))}, ${c.bold(fmtBytes(todoBytes))}` +
        (replaced ? c.yellow(`  (${replaced} replace a different file on the target)`) : ''),
    ],
    ...(skipped ? [['Skip', `${plural(skipped, 'file')} already on the target`]] : []),
    ...(markers.length ? [['Folders', `${plural(markers.length, 'empty folder')}`]] : []),
    ['How', same ? 'server-side copy (same server and key)' : 'streamed through this machine, nothing saved to disk'],
    ...(todo.length ? [['Parallel', `${Math.min(jobs, todo.length)} at a time`]] : []),
  ]);
  if (move) log.warn(`Each file is ${c.bold('deleted from the source')} after its copy is verified on the target.`);

  if (o['dry-run']) {
    console.log('');
    todo.slice(0, 50).forEach((f) => console.log(`  ${c.cyan('+')} ${f.key} ${c.dim('->')} ${f.dstKey} ${c.dim(fmtBytes(f.size))}`));
    if (todo.length > 50) console.log(c.dim(`    ... and ${todo.length - 50} more`));
    log.info('Dry run: nothing was changed.');
    return 0;
  }
  if (!todo.length && !markers.length) {
    log.ok('Everything is already on the target.');
    return 0;
  }
  if (interactive && !(await confirm(move ? 'Start the move?' : 'Start the copy?', !move))) {
    console.log(c.yellow('Cancelled. Nothing was copied.'));
    return 0;
  }
  closePrompts(); // readline would otherwise swallow Ctrl+C during the transfer

  for (const key of markers) await putFolder(dst.client, dst.cfg.bucket, key).catch(() => {});

  section(move ? 'Moving' : 'Copying', 'Ctrl+C to stop; run again to resume');
  const started = Date.now();
  const res = todo.length ? await transferAll({ todo, src, dst, jobs, move, serverSide: same }) : { ok: [], failed: [], deleted: 0, deleteFailed: [] };
  const ms = Date.now() - started;
  const bytes = res.ok.reduce((s, f) => s + f.size, 0);

  section(res.cancelled ? 'Stopped' : res.failed.length || res.deleteFailed.length ? 'Finished with errors' : 'Done');
  table([
    [move ? 'Moved' : 'Copied', `${c.green(plural(res.ok.length, 'file'))}, ${fmtBytes(bytes)}`],
    ...(move && res.deleteFailed.length ? [['Not deleted', c.yellow(`${plural(res.deleteFailed.length, 'file')} (copied, still in source)`)]] : []),
    ...(skipped ? [['Skipped', `${plural(skipped, 'file')} (already there)`]] : []),
    ...(res.failed.length ? [['Failed', c.red(plural(res.failed.length, 'file'))]] : []),
    ...(res.cancelled ? [['Left', `${plural(todo.length - res.ok.length - res.failed.length, 'file')} (run again to resume)`]] : []),
    ['Time', `${fmtDuration(ms)}${bytes ? c.dim(`  avg ${fmtBytes((bytes * 1000) / Math.max(ms, 1))}/s`) : ''}`],
    ['Target', s3url(dst.cfg)],
  ]);
  if (res.failed.length || res.deleteFailed.length) {
    console.log('');
    res.failed.forEach((f) => log.error(`${f.rel}: ${f.message}`));
    res.deleteFailed.forEach((f) => log.warn(`${f.rel}: copied but not deleted from source: ${f.message}`));
    log.detail('Run the same command again to retry; files already on the target are skipped.');
  }
  if (res.cancelled) return 130;
  return res.failed.length || res.deleteFailed.length ? 1 : 0;
}

main()
  .then((code) => {
    closePrompts();
    process.exitCode = code;
  })
  .catch((err) => {
    closePrompts();
    if (err instanceof UsageError || err instanceof ConnectionError) {
      log.error(err.message);
      log.detail('Run with --help for usage.');
      process.exitCode = 2;
    } else {
      log.error(err?.stack ?? String(err));
      process.exitCode = 1;
    }
  });
