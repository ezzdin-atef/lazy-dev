import { usageError } from '#shared/cli/options.ts';
import { EXIT } from '#shared/cli/program.ts';
import { AppError, isCancel } from '#shared/errors.ts';
import { askYesNo, chooseMany, isInteractive } from '#shared/ui/prompts.ts';
import { keyValueTable } from '#shared/ui/table.ts';
import { c, out } from '#shared/ui/theme.ts';
import { pluralize } from '#shared/utils/format.ts';
import { askServer, openServer } from '../prompts/server.prompt.ts';
import { resolveServerUrl } from '../saved-servers.ts';
import { backUpSource, newBackupFolder } from '../services/backup.ts';
import { connect, type DbServer } from '../services/connection.ts';
import { listDatabases, type DatabaseInfo } from '../services/databases.ts';
import { buildPlan } from '../services/migration-plan.ts';
import { readSourceSchema } from '../services/read-schema.ts';
import { startSnapshot } from '../services/snapshot.ts';
import { printStep } from '../services/statement-runner.ts';

export interface DownloadOptions {
  server?: string;
  /** Repeatable. */
  database?: string[];
  all?: boolean;
  schema?: string[];
  excludeSchema?: string[];
  backupDir: string;
  yes?: boolean;
}

/** Save databases (structure and data) as plain SQL files on this computer. */
export async function downloadWorkflow(
  options: DownloadOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const interactive = !options.yes;
  if (interactive && !isInteractive())
    throw usageError('The questions need a terminal', 'Add --yes to run without questions.');

  const server = await openSource(options.server, interactive, env.SOURCE_DATABASE_URL);
  const databases = await chooseDatabases(server, options, interactive);
  return saveDatabases(server, databases, options, interactive);
}

async function openSource(given: string | undefined, interactive: boolean, fromEnv: string | undefined) {
  if (given) return openServer(resolveServerUrl(given), 'Database');
  if (interactive) return askServer('Database', fromEnv);
  if (fromEnv) return openServer(fromEnv, 'Database');
  throw usageError('No server', 'Pass --server <url or saved name>, or set SOURCE_DATABASE_URL.');
}

async function chooseDatabases(server: DbServer, options: DownloadOptions, interactive: boolean): Promise<string[]> {
  if (options.database?.length) return options.database;
  if (options.all) return downloadable(await listDatabases(server)).map((d) => d.name);
  if (interactive) return pickDatabases(server, await listDatabases(server));
  if (server.database) return [server.database];
  throw usageError('No database to download', 'Pass --database <name>, --all, or put the database in the URL.');
}

const downloadable = (databases: DatabaseInfo[]): DatabaseInfo[] => {
  const usable = databases.filter((d) => d.canConnect);
  if (!usable.length) throw new AppError('INVALID_INPUT', 'This login may not connect to any database');
  return usable;
};

/** Tick one or more of the databases this login may connect to. */
export async function pickDatabases(server: DbServer, databases: DatabaseInfo[]): Promise<string[]> {
  return chooseMany(
    'Which databases? (space = tick, a = all, enter = download)',
    downloadable(databases).map((d) => ({
      name: `${d.name}  ${c.dim(`${d.size ?? ''}  owner ${d.owner}`)}`,
      value: d.name,
      checked: d.name === server.database,
    })),
  );
}

/** Download each database into its own folder. One that fails does not stop the others. */
export async function saveDatabases(
  server: DbServer,
  databases: string[],
  options: Omit<DownloadOptions, 'server' | 'database' | 'all'>,
  interactive: boolean,
): Promise<number> {
  out.line();
  const rows: Array<[string, string]> = [
    ['Server', `${server.user}@${server.host}:${server.port}`],
    ['Databases', databases.join(', ')],
    ['Save to', `${options.backupDir}${c.dim('/<database>-<id>/<database>.sql')}`],
  ];
  if (options.schema) rows.push(['Schemas', options.schema.join(', ')]);
  if (options.excludeSchema) rows.push(['Skipped schemas', options.excludeSchema.join(', ')]);
  out.line(keyValueTable(rows));
  if (/-pooler\./.test(server.host))
    out.warn('This host is a connection pooler. Use the direct host (without "-pooler") for a consistent copy.');
  const question = databases.length === 1 ? 'Download it?' : `Download these ${databases.length} databases?`;
  if (interactive && !(await askYesNo(question, true))) throw new AppError('CANCELLED', 'Cancelled');

  const saved: string[] = [];
  const failed: string[] = [];
  for (const database of databases) {
    try {
      saved.push(await saveDatabase({ ...server, label: 'Source', database }, options));
    } catch (err) {
      if (isCancel(err) || databases.length === 1) throw err;
      out.fail(`${database}: ${(err as Error).message}`);
      failed.push(database);
    }
  }
  out.line();
  if (saved.length) out.info(`Restore into an empty database with: ${c.dim('psql "postgresql://..." -f <file>')}`);
  if (databases.length > 1) {
    out.success(`Downloaded ${pluralize(saved.length, 'database')}`);
    if (failed.length) out.fail(`Failed: ${failed.join(', ')}`);
  }
  return failed.length ? EXIT.failed : EXIT.ok;
}

/** Save one database, read from one snapshot. Returns the file. */
async function saveDatabase(
  source: DbServer,
  options: Pick<DownloadOptions, 'schema' | 'excludeSchema' | 'backupDir'>,
): Promise<string> {
  printStep(`Downloading ${source.database}`);
  const client = await connect(source);
  try {
    // One snapshot, so every table is saved as it was at the same moment.
    const snapshot = await startSnapshot(client);
    const schema = await readSourceSchema(client, {
      include: options.schema ?? [],
      exclude: options.excludeSchema ?? [],
    });
    out.info(`Schemas: ${schema.schemas.join(', ')}, ${pluralize(schema.tables.length, 'table')}`);
    for (const u of schema.unsupported) out.warn(`Not saved: ${u.kind} ${u.name}`);
    const file = await backUpSource({
      client,
      source,
      schemas: schema.schemas,
      plan: buildPlan(schema),
      folder: newBackupFolder(source.database, options.backupDir),
      project: source.database,
      consistentSnapshot: snapshot !== null,
    });
    await client.query('COMMIT');
    return file;
  } finally {
    await client.end().catch(() => undefined);
  }
}
