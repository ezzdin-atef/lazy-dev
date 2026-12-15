import { usageError } from '#shared/cli/options.ts';
import { EXIT } from '#shared/cli/program.ts';
import { AppError } from '#shared/errors.ts';
import { s3Url, serverName, type CliValues } from '#shared/s3/connection.ts';
import { explainS3Error, isRetryable } from '#shared/s3/errors.ts';
import { openBucket, type OpenBucket } from '#shared/s3/open-bucket.ts';
import { runTransferQueue, type FailedItem, type QueueResult } from '#shared/s3/transfer-queue.ts';
import { askYesNo, choose, isInteractive } from '#shared/ui/prompts.ts';
import { keyValueTable } from '#shared/ui/table.ts';
import { c, out } from '#shared/ui/theme.ts';
import { treeSelect } from '#shared/ui/tree-select.ts';
import { formatBytes, formatDuration, formatSpeed, pluralize } from '#shared/utils/format.ts';
import { withRetry } from '#shared/utils/retry.ts';
import { SOURCE, TARGET } from './connection-sides.ts';
import { copyObject, createFolder, deleteObject, isSameServer, type ObjectCopy } from './copy-object.ts';
import { pathFilter } from './path-filter.ts';

export interface TransferOptions extends CliValues {
  include?: string[];
  exclude?: string[];
  move?: boolean;
  overwrite?: boolean;
  dryRun?: boolean;
  jobs: number;
  yes?: boolean;
}

interface PlannedCopy extends ObjectCopy {
  /** Path below the source folder. */
  path: string;
  /** Size of the object that is already on the target. */
  existingSize: number | undefined;
}

interface TransferPlan {
  source: OpenBucket;
  target: OpenBucket;
  copies: PlannedCopy[];
  /** Files left out because they are already on the target. */
  skipped: number;
  /** Empty folders to create on the target. */
  folders: string[];
  move: boolean;
  serverSide: boolean;
  jobs: number;
}

const MAX_LISTED = 50;
const totalSize = (files: Array<{ size: number }>): number => files.reduce((sum, f) => sum + f.size, 0);
const countAndSize = (files: Array<{ size: number }>): string =>
  `${c.bold(pluralize(files.length, 'file'))}, ${c.bold(formatBytes(totalSize(files)))}`;
const cancelled = (): AppError => new AppError('CANCELLED', 'Cancelled');

export async function transferWorkflow(options: TransferOptions): Promise<number> {
  const interactive = !options.yes && isInteractive();
  if (interactive) out.heading('Copy or move files between buckets');

  const source = await openBucket(options, SOURCE, interactive);
  if (!source.listing.files.length) {
    out.warn(`There are no files in ${s3Url(source.connection)}.`);
    return EXIT.ok;
  }
  const target = await openBucket(options, TARGET, interactive, source.connection);
  const serverSide = isSameServer(source.connection, target.connection);
  if (serverSide && s3Url(source.connection) === s3Url(target.connection))
    throw usageError('Source and target are the same bucket and folder');

  const selected = await selectCopies(options, source, target, interactive);
  const copies = await skipExisting(selected, options.overwrite ?? false, interactive);
  const everything = selected.length === source.listing.files.length;
  const plan: TransferPlan = {
    source,
    target,
    copies,
    skipped: selected.length - copies.length,
    folders: everything ? missingFolders(source, target) : [],
    move: options.move ?? (interactive && copies.length > 0 && (await askMove())),
    serverSide,
    jobs: options.jobs,
  };

  printPlan(plan);
  if (options.dryRun) {
    printDryRun(plan);
    return EXIT.ok;
  }
  if (!copies.length && !plan.folders.length) {
    out.success('Everything is already on the target.');
    return EXIT.ok;
  }
  // A move deletes files, so Enter alone does not start it.
  if (interactive && !(await askYesNo(plan.move ? 'Start the move?' : 'Start the copy?', !plan.move)))
    throw cancelled();
  return runPlan(plan);
}

// --- planning ---------------------------------------------------------------

async function selectCopies(
  options: TransferOptions,
  source: OpenBucket,
  target: OpenBucket,
  interactive: boolean,
): Promise<PlannedCopy[]> {
  const from = source.connection.prefix ?? '';
  const to = target.connection.prefix ?? '';
  const onTarget = new Map([...target.listing.files, ...target.listing.folders].map((f) => [f.key, f.size]));
  const all = source.listing.files.map((file): PlannedCopy => {
    const path = file.key.startsWith(from) ? file.key.slice(from.length) : file.key;
    return { ...file, path, targetKey: to + path, existingSize: onTarget.get(to + path) };
  });

  if (options.include?.length || options.exclude?.length) {
    const matches = pathFilter(options.include, options.exclude);
    const selected = all.filter((f) => matches(f.path));
    if (!selected.length) throw usageError('--include/--exclude matched no files');
    return selected;
  }
  if (!interactive) return all;

  for (;;) {
    const picked = await treeSelect(all, {
      title: 'Select files to transfer',
      subtitle: `${s3Url(source.connection)} -> ${s3Url(target.connection)}`,
    });
    if (!picked) throw cancelled();
    if (picked.length) return picked.map((i) => all[i]!);
    if (!(await askYesNo('Nothing is selected. Pick again?', true))) throw cancelled();
  }
}

async function skipExisting(selected: PlannedCopy[], overwrite: boolean, interactive: boolean): Promise<PlannedCopy[]> {
  const missing = selected.filter((f) => f.existingSize !== f.size);
  const present = selected.length - missing.length;
  if (overwrite || !present) return selected;
  if (!interactive) return missing;
  return choose(`${pluralize(present, 'file')} already on the target, with the same size:`, [
    { name: 'Skip them', value: missing },
    { name: 'Copy them again', value: selected },
  ]);
}

async function askMove(): Promise<boolean> {
  return choose('Copy or move?', [
    { name: `Copy  ${c.dim('the source stays as it is')}`, value: false },
    { name: `Move  ${c.dim('each file is deleted from the source once its copy is verified')}`, value: true },
  ]);
}

function missingFolders(source: OpenBucket, target: OpenBucket): string[] {
  const from = source.connection.prefix ?? '';
  const to = target.connection.prefix ?? '';
  const onTarget = new Set(target.listing.folders.map((f) => f.key));
  return source.listing.folders.map((f) => to + f.key.slice(from.length)).filter((key) => key && !onTarget.has(key));
}

// --- running ----------------------------------------------------------------

async function runPlan(plan: TransferPlan): Promise<number> {
  const from = { client: plan.source.client, bucket: plan.source.connection.bucket };
  const to = { client: plan.target.client, bucket: plan.target.connection.bucket };
  for (const key of plan.folders) await createFolder(to.client, to.bucket, key).catch(() => undefined);

  const notDeleted: Array<FailedItem<PlannedCopy>> = [];
  const deleteFromSource = async (item: PlannedCopy, signal: AbortSignal): Promise<string> => {
    try {
      await withRetry(() => deleteObject(from.client, from.bucket, item.key), { signal, isRetryable });
      return c.dim('(moved)');
    } catch (err) {
      notDeleted.push({ item, message: explainS3Error(err, plan.source.connection).message });
      return c.warn('(copied, but could not be deleted from the source)');
    }
  };

  out.line(c.dim('\nCtrl+C stops. Run it again to continue where it stopped.'));
  const result = await runTransferQueue<PlannedCopy>({
    items: plan.copies,
    jobs: plan.jobs,
    label: (file) => file.path,
    endpoint: plan.target.connection.endpoint,
    transfer: (file, io) => copyObject(from, to, file, { ...io, serverSide: plan.serverSide }),
    ...(plan.move ? { afterEach: deleteFromSource } : {}),
  });
  return printResult(plan, result, notDeleted);
}

// --- printing ---------------------------------------------------------------

function printPlan({ source, target, copies, skipped, folders, move, serverSide, jobs }: TransferPlan): void {
  const replaced = copies.filter((f) => f.existingSize !== undefined && f.existingSize !== f.size).length;
  const place = ({ connection }: OpenBucket): string => `${s3Url(connection)}  ${c.dim(serverName(connection))}`;
  out.line();
  out.line(
    keyValueTable([
      ['From', place(source)],
      ['To', place(target)],
      [
        move ? 'Move' : 'Copy',
        countAndSize(copies) + (replaced ? c.warn(`  (${replaced} replace a different file on the target)`) : ''),
      ],
      ...(skipped ? [['Skip', `${pluralize(skipped, 'file')} already on the target`] as [string, string]] : []),
      ...(folders.length ? [['Folders', pluralize(folders.length, 'empty folder')] as [string, string]] : []),
      ['How', serverSide ? 'copied by the server itself' : 'streamed through this computer, nothing saved to disk'],
      ...(copies.length ? [['At a time', String(Math.min(jobs, copies.length))] as [string, string]] : []),
    ]),
  );
  if (move) out.warn('Each file is deleted from the source after its copy is verified on the target.');
}

function printDryRun({ copies }: TransferPlan): void {
  for (const file of copies.slice(0, MAX_LISTED))
    out.line(`  ${c.accent('+')} ${file.key} ${c.dim('->')} ${file.targetKey}  ${c.dim(formatBytes(file.size))}`);
  if (copies.length > MAX_LISTED) out.line(c.dim(`    ... and ${copies.length - MAX_LISTED} more`));
  out.info('Dry run: nothing was changed.');
}

function printResult(
  { copies, move, target }: TransferPlan,
  result: QueueResult<PlannedCopy>,
  notDeleted: Array<FailedItem<PlannedCopy>>,
): number {
  const { done, failed, durationMs } = result;
  const left = copies.length - done.length - failed.length;
  const hasErrors = failed.length + notDeleted.length > 0;
  out.heading(result.cancelled ? 'Stopped' : hasErrors ? 'Finished with errors' : 'Done');
  out.line(
    keyValueTable([
      [move ? 'Moved' : 'Copied', countAndSize(done)],
      ...(notDeleted.length
        ? [
            ['Not deleted', c.warn(`${pluralize(notDeleted.length, 'file')} (copied, still in the source)`)] as [
              string,
              string,
            ],
          ]
        : []),
      ...(failed.length ? [['Failed', c.err(pluralize(failed.length, 'file'))] as [string, string]] : []),
      ...(left ? [['Left', pluralize(left, 'file')] as [string, string]] : []),
      [
        'Time',
        `${formatDuration(durationMs)}  ${c.dim(formatSpeed((totalSize(done) * 1000) / Math.max(durationMs, 1)))}`,
      ],
      ['Target', s3Url(target.connection)],
    ]),
  );
  for (const { item, message } of failed) out.fail(`${item.path}: ${message}`);
  for (const { item, message } of notDeleted)
    out.warn(`${item.path}: copied but not deleted from the source: ${message}`);
  if (failed.length || result.cancelled) out.info('Run it again to continue. Files already on the target are skipped.');
  if (result.cancelled) return EXIT.cancelled;
  return hasErrors ? EXIT.failed : EXIT.ok;
}
