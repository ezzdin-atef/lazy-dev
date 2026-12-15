import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { usageError } from '#shared/cli/options.ts';
import { EXIT } from '#shared/cli/program.ts';
import { AppError } from '#shared/errors.ts';
import type { S3File } from '#shared/s3/client.ts';
import { s3Url, serverName, type CliValues } from '#shared/s3/connection.ts';
import { openBucket, type OpenBucket } from '#shared/s3/open-bucket.ts';
import { runTransferQueue, type QueueResult } from '#shared/s3/transfer-queue.ts';
import { ask, askYesNo, choose, isInteractive } from '#shared/ui/prompts.ts';
import { keyValueTable } from '#shared/ui/table.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { treeSelect } from '#shared/ui/tree-select.ts';
import { formatBytes, formatCount, formatDate, formatDuration, formatSpeed, pluralize } from '#shared/utils/format.ts';
import { SIDE } from './connection-side.ts';
import { downloadFile, localPath, planDownloads, type PlannedDownload } from './local-files.ts';
import { selectFiles } from './selection.ts';

export interface DownloadOptions extends CliValues {
  out?: string;
  select?: string;
  list?: boolean;
  overwrite?: boolean;
  jobs: number;
  yes?: boolean;
}

const MAX_LISTED = 1000;
const totalSize = (files: S3File[]): number => files.reduce((sum, f) => sum + f.size, 0);
const countAndSize = (files: S3File[]): string =>
  `${c.bold(pluralize(files.length, 'file'))}, ${c.bold(formatBytes(totalSize(files)))}`;

export async function downloadWorkflow(options: DownloadOptions): Promise<number> {
  const interactive = !options.yes && isInteractive();
  if (interactive) out.heading(`${icon.download} Download from a bucket`);

  const bucket = await openBucket(options, SIDE, interactive);
  const { files } = bucket.listing;
  if (!files.length) {
    out.warn(`There are no files in ${s3Url(bucket.connection)}.`);
    return EXIT.ok;
  }
  if (options.list) {
    printFiles(files, bucket.connection.prefix);
    return EXIT.ok;
  }

  const chosen = options.select || !interactive ? selectFiles(options.select ?? 'all', files) : await askFiles(bucket);
  const folder = await resolveFolder(options, bucket, interactive);
  const downloads = await reviewPlan(chosen, folder);
  const todo = await skipExisting(downloads, options.overwrite ?? false, interactive);

  await printSummary(bucket, folder, downloads, todo, options.jobs);
  if (!todo.length) {
    out.success('Everything is already downloaded.');
    return EXIT.ok;
  }
  if (interactive && !(await askYesNo('Start the download?', true))) throw new AppError('CANCELLED', 'Cancelled');

  await mkdir(folder, { recursive: true });
  if (chosen.length === files.length) await createEmptyFolders(bucket, folder);
  out.line(c.dim('\nCtrl+C stops. Run it again to continue where it stopped.'));
  const result = await runTransferQueue({
    items: todo,
    jobs: options.jobs,
    label: (file) => file.key,
    endpoint: bucket.connection.endpoint,
    transfer: (file, io) => downloadFile(bucket.client, bucket.connection.bucket, file, io),
  });
  return printResult(result, todo, folder);
}

// --- choosing ---------------------------------------------------------------

async function askFiles({ listing, connection }: OpenBucket): Promise<S3File[]> {
  const { files } = listing;
  const latest = selectFiles('latest', files)[0]!;
  const how = await choose('What do you want to download?', [
    {
      name: `Everything  ${c.dim(`${pluralize(files.length, 'file')}, ${formatBytes(totalSize(files))}`)}`,
      value: 'all',
    },
    {
      name: `Only the newest file  ${c.dim(`${latest.key}, ${formatDate(latest.modified ?? undefined)}`)}`,
      value: 'latest',
    },
    { name: 'Pick files and folders', value: 'pick' },
    { name: 'Type numbers or a pattern, e.g. *.sql.gz', value: 'type' },
  ]);
  if (how === 'all') return files;
  if (how === 'latest') return [latest];
  if (how === 'pick') return pickFiles(files, connection.prefix);

  printFiles(files, connection.prefix);
  const answer = await ask('Which files? (3 or 1,4-7 or latest:3 or *.gz)', {
    required: true,
    validate: (text) => {
      try {
        selectFiles(text, files);
        return true;
      } catch (err) {
        return (err as Error).message;
      }
    },
  });
  return selectFiles(answer, files);
}

async function pickFiles(files: S3File[], prefix = ''): Promise<S3File[]> {
  const items = files.map((f) => ({ path: withoutPrefix(f.key, prefix), size: f.size, modified: f.modified }));
  for (;;) {
    const picked = await treeSelect(items, { title: 'Select files to download', selected: false });
    if (!picked) throw new AppError('CANCELLED', 'Cancelled');
    if (picked.length) return picked.map((i) => files[i]!);
    if (!(await askYesNo('Nothing is selected. Pick again?', true))) throw new AppError('CANCELLED', 'Cancelled');
  }
}

async function resolveFolder(options: DownloadOptions, bucket: OpenBucket, interactive: boolean): Promise<string> {
  const given = options.out ?? process.env.S3_DOWNLOAD_DIR;
  if (options.out || (given && !interactive)) return path.resolve(given!);
  if (!interactive) throw usageError('No folder to download into', 'Pass --out <folder> or set S3_DOWNLOAD_DIR.');
  return path.resolve(
    await ask('Download into which folder?', {
      required: true,
      default: given ?? path.join('downloads', bucket.connection.bucket),
      validate: (v) => !/[<>"|?*]/.test(v) || 'That is not a valid folder name.',
    }),
  );
}

async function reviewPlan(files: S3File[], folder: string): Promise<PlannedDownload[]> {
  const { downloads, unsafe, clashes, renamed } = await planDownloads(files, folder);
  const sample = (keys: string[]) => keys.slice(0, 3).join(', ') + (keys.length > 3 ? ', ...' : '');
  if (unsafe.length) out.warn(`Skipping ${pluralize(unsafe.length, 'file')} with ".." in the path: ${sample(unsafe)}`);
  if (clashes.length)
    out.warn(`Skipping ${pluralize(clashes.length, 'file')} with the same local name as another: ${sample(clashes)}`);
  if (renamed.length) {
    out.warn(`${pluralize(renamed.length, 'name')} changed to be valid on Windows:`);
    for (const r of renamed.slice(0, 5)) out.line(c.dim(`    ${r.key} -> ${path.relative(folder, r.target)}`));
  }
  return downloads;
}

async function skipExisting(
  downloads: PlannedDownload[],
  overwrite: boolean,
  interactive: boolean,
): Promise<PlannedDownload[]> {
  const missing = downloads.filter((f) => f.existingSize !== f.size);
  const present = downloads.length - missing.length;
  if (overwrite || !present) return downloads;
  if (!interactive) return missing;
  return choose(`${pluralize(present, 'file')} already in the folder, with the same size:`, [
    { name: 'Skip them', value: missing },
    { name: 'Download them again', value: downloads },
  ]);
}

/** Empty "folders" of the bucket are kept as empty folders. */
async function createEmptyFolders({ listing }: OpenBucket, folder: string): Promise<void> {
  for (const marker of listing.folders) {
    const target = localPath(folder, marker.key);
    if (target) await mkdir(target, { recursive: true }).catch(() => undefined);
  }
}

// --- printing ---------------------------------------------------------------

function withoutPrefix(key: string, prefix = ''): string {
  return key.startsWith(prefix) ? key.slice(prefix.length) || key : key;
}

function printFiles(files: S3File[], prefix: string | undefined): void {
  const numberWidth = String(files.length).length;
  const sizeWidth = Math.max(4, ...files.slice(0, MAX_LISTED).map((f) => formatBytes(f.size).length));
  const latest = files.length > 1 ? selectFiles('latest', files)[0] : undefined;
  out.line(c.dim(`\n  ${'#'.padStart(numberWidth)}  ${'Size'.padStart(sizeWidth)}  ${'Modified'.padEnd(16)}  File`));
  files.slice(0, MAX_LISTED).forEach((file, i) => {
    const name = withoutPrefix(file.key, prefix);
    const cut = name.lastIndexOf('/') + 1;
    out.line(
      `  ${c.accent(String(i + 1).padStart(numberWidth))}  ${formatBytes(file.size).padStart(sizeWidth)}  ` +
        `${c.dim(formatDate(file.modified ?? undefined).padEnd(16))}  ${c.dim(name.slice(0, cut))}${c.bold(name.slice(cut))}` +
        (file === latest ? c.ok('  <- newest') : ''),
    );
  });
  if (files.length > MAX_LISTED)
    out.line(c.dim(`  ... ${formatCount(files.length - MAX_LISTED)} more (their numbers and patterns work too)`));
  out.line(`\n  ${countAndSize(files)}`);
}

async function printSummary(
  { connection }: OpenBucket,
  folder: string,
  downloads: PlannedDownload[],
  todo: PlannedDownload[],
  jobs: number,
): Promise<void> {
  const inUse = (await readdir(folder).catch(() => [])).length > 0;
  const replaced = todo.filter((f) => f.existingSize !== undefined && f.existingSize !== f.size).length;
  const skipped = downloads.length - todo.length;
  out.line();
  out.line(
    keyValueTable([
      ['From', `${s3Url(connection)}  ${c.dim(serverName(connection))}`],
      ['Into', `${folder}  ${c.dim(inUse ? '(has files)' : '(new)')}`],
      ['Download', countAndSize(todo) + (replaced ? c.warn(`  (${replaced} replace a different local file)`) : '')],
      ...(skipped ? [['Skip', `${pluralize(skipped, 'file')} already downloaded`] as [string, string]] : []),
      ...(todo.length ? [['At a time', String(Math.min(jobs, todo.length))] as [string, string]] : []),
    ]),
  );
}

function printResult(result: QueueResult<PlannedDownload>, todo: PlannedDownload[], folder: string): number {
  const { done, failed, cancelled, durationMs } = result;
  const bytes = totalSize(done);
  const left = todo.length - done.length - failed.length;
  out.heading(cancelled ? 'Stopped' : failed.length ? 'Finished with errors' : 'Done');
  out.line(
    keyValueTable([
      ['Downloaded', countAndSize(done)],
      ...(failed.length ? [['Failed', c.err(pluralize(failed.length, 'file'))] as [string, string]] : []),
      ...(left ? [['Left', pluralize(left, 'file')] as [string, string]] : []),
      ['Time', `${formatDuration(durationMs)}  ${c.dim(formatSpeed((bytes * 1000) / Math.max(durationMs, 1)))}`],
      ['Folder', folder],
    ]),
  );
  for (const { item, message } of failed) out.fail(`${item.key}: ${message}`);
  if (failed.length || cancelled) out.info('Run it again to get only the missing files.');
  if (cancelled) return EXIT.cancelled;
  return failed.length ? EXIT.failed : EXIT.ok;
}
