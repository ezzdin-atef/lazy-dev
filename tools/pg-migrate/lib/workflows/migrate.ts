import { writeFileSync } from 'node:fs';
import type pg from 'pg';
import { usageError } from '#shared/cli/options.ts';
import { EXIT } from '#shared/cli/program.ts';
import { AppError } from '#shared/errors.ts';
import { askYesNo, isInteractive } from '#shared/ui/prompts.ts';
import { keyValueTable } from '#shared/ui/table.ts';
import { c, out } from '#shared/ui/theme.ts';
import { formatCount, formatDuration, pluralize } from '#shared/utils/format.ts';
import type { MigrateOptions } from '../options.ts';
import { backUpSource, newBackupFolder } from '../services/backup.ts';
import { connect, describeServer, type DbServer } from '../services/connection.ts';
import { copyData } from '../services/copy-data.ts';
import { buildPlan, type DataTable, type MigrationPlan } from '../services/migration-plan.ts';
import { provisionTarget } from '../services/provision-target.ts';
import { notInExtension, readSourceSchema } from '../services/read-schema.ts';
import type { SourceSchema } from '../services/schema-model.ts';
import { qualifiedName, quoteName } from '../services/sql.ts';
import { printStep, StatementRunner, type Failure } from '../services/statement-runner.ts';
import { prepareSetup, type MigrationSetup } from './setup.ts';

type Row = [label: string, value: string];

interface TargetClients {
  /** Logged in as the target user, who ends up owning everything. */
  owner: pg.Client;
  /** For extensions and for dropping schemas of other owners. */
  admin: pg.Client;
}

export async function migrateWorkflow(options: MigrateOptions): Promise<number> {
  const interactive = !options.yes;
  if (interactive && !isInteractive())
    throw usageError('The questions need a terminal', 'Add --yes to run without questions.');
  const setup = await prepareSetup(options, interactive);
  const backupFolder = setup.project === undefined ? undefined : newBackupFolder(setup.project, options.backupDir);

  printSummary(setup, options, backupFolder);
  const question = backupFolder ? 'Download the backup and start the migration?' : 'Start the migration?';
  if (interactive && !(await askYesNo(question, true))) throw new AppError('CANCELLED', 'Cancelled');
  return new Migration(setup, options, backupFolder, interactive).run();
}

function printSummary(setup: MigrationSetup, options: MigrateOptions, backupFolder: string | undefined): void {
  const { source, target, actions, project } = setup;
  const mode = options.schemaOnly ? 'structure only' : 'structure and data';
  const rows: Row[] = [
    ['Source', describeServer(source)],
    ['Target', [describeServer(target), ...actions.map((a) => c.dim(`- ${a}`))].join('\n')],
    ['Copy', mode + (options.clean ? c.warn(', replacing what is on the target') : '')],
  ];
  if (backupFolder) rows.unshift(['Project', c.bold(project!)], ['Backup', `${backupFolder}  ${c.dim('made first')}`]);
  if (options.schema) rows.push(['Schemas', options.schema.join(', ')]);
  if (options.excludeSchema) rows.push(['Skipped schemas', options.excludeSchema.join(', ')]);
  out.line();
  out.line(keyValueTable(rows));
  if (!backupFolder) out.warn('The source is not backed up (--skip-backup).');
  if (/-pooler\./.test(source.host))
    out.warn('The source host is a connection pooler. Use the direct host (without "-pooler") for a consistent copy.');
}

/** One run, step by step. `run` is the table of contents. */
class Migration {
  private readonly setup: MigrationSetup;
  private readonly options: MigrateOptions;
  private readonly backupFolder: string | undefined;
  private readonly interactive: boolean;
  private readonly started = Date.now();
  private readonly clients: pg.Client[] = [];
  private readonly runner = new StatementRunner();
  private backupFile: string | undefined;

  constructor(setup: MigrationSetup, options: MigrateOptions, backupFolder: string | undefined, interactive: boolean) {
    this.setup = setup;
    this.options = options;
    this.backupFolder = backupFolder;
    this.interactive = interactive;
  }

  async run(): Promise<number> {
    const withData = !this.options.schemaOnly;
    try {
      const source = await this.open(this.setup.source);
      const snapshot = await startSnapshot(source);
      const schema = await this.readSchema(source);
      const plan = buildPlan(schema);

      // The backup comes before anything on the target is touched.
      await this.backUp(source, schema, plan, snapshot);
      const target = await this.openTarget();
      await this.makeRoom(target, schema.schemas);

      await this.createStructure(target, plan);
      const rows = withData ? await this.copyRows(plan.dataTables, snapshot) : 0;
      await this.finishStructure(target.owner, plan, withData);

      const mismatches =
        withData && !this.options.skipVerify ? await countMismatches(source, target.owner, plan.dataTables) : 0;
      await source.query('COMMIT');
      return this.report(plan, rows, mismatches);
    } catch (err) {
      if (this.backupFile) out.info(`The backup of the source is safe: ${this.backupFile}`);
      throw err;
    } finally {
      await Promise.all(this.clients.map((client) => client.end().catch(() => undefined)));
    }
  }

  private async open(server: DbServer, database?: string): Promise<pg.Client> {
    const client = await connect(server, database);
    this.clients.push(client);
    return client;
  }

  private async readSchema(source: pg.Client): Promise<SourceSchema> {
    printStep('Reading the source');
    const schema = await readSourceSchema(source, {
      include: this.options.schema ?? [],
      exclude: this.options.excludeSchema ?? [],
    });
    out.info(`Schemas: ${schema.schemas.join(', ')}`);
    out.info(
      [
        pluralize(schema.tables.length, 'table'),
        pluralize(schema.views.length, 'view'),
        pluralize(schema.sequences.length, 'sequence'),
        pluralize(schema.functions.length, 'function'),
        pluralize(schema.enums.length + schema.domains.length + schema.composites.length, 'type'),
        pluralize(schema.indexes.length, 'index', 'indexes'),
        pluralize(schema.constraints.length, 'constraint'),
        pluralize(schema.triggers.length, 'trigger'),
        pluralize(schema.extensions.length, 'extension'),
      ].join(', '),
    );
    for (const u of schema.unsupported) out.warn(`Not migrated: ${u.kind} ${u.name}`);
    return schema;
  }

  private async backUp(
    client: pg.Client,
    schema: SourceSchema,
    plan: MigrationPlan,
    snapshot: string | null,
  ): Promise<void> {
    if (!this.backupFolder) return;
    printStep('Backing up the source');
    this.backupFile = await backUpSource({
      client,
      source: this.setup.source,
      schemas: schema.schemas,
      plan,
      folder: this.backupFolder,
      project: this.setup.project!,
      consistentSnapshot: snapshot !== null,
    });
  }

  private async openTarget(): Promise<TargetClients> {
    const { target, admin, resetPassword } = this.setup;
    printStep('Preparing the target user and database');
    await provisionTarget({ target, admin, resetPassword, locale: this.options.locale });
    const clients = { owner: await this.open(target), admin: await this.open(admin, target.database) };
    for (const client of [clients.owner, clients.admin])
      await client.query("SET check_function_bodies = off; SET search_path = ''; SET client_min_messages = warning");
    return clients;
  }

  /** The migrated schemas must be empty. Dropping them needs --clean or a clear yes. */
  private async makeRoom(target: TargetClients, schemas: string[]): Promise<void> {
    const existing = await target.owner.query<{ name: string }>(
      `select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r','p','v','m','f') and n.nspname = any($1) and ${notInExtension('pg_class', 'c.oid')} limit 10`,
      [schemas],
    );
    if (!existing.rows.length) return;

    const names = existing.rows.map((r) => r.name).join(', ') + (existing.rows.length === 10 ? ', ...' : '');
    const { database } = this.setup.target;
    if (!this.options.clean) {
      if (!this.interactive)
        throw new AppError('USAGE', `The target database "${database}" is not empty`, {
          detail: `It contains ${names}`,
          hint: 'Add --clean to drop and recreate the migrated schemas.',
        });
      out.warn(`Database "${database}" is not empty. It contains: ${names}`);
      if (!(await askYesNo(`Delete everything in the schemas ${schemas.join(', ')} of "${database}"?`, false)))
        throw new AppError('CANCELLED', 'Cancelled');
    }
    printStep('Cleaning the target');
    const present = await target.owner.query<{ nspname: string }>(
      'select nspname from pg_namespace where nspname = any($1)',
      [schemas],
    );
    for (const { nspname } of present.rows) {
      await target.admin.query(`DROP SCHEMA ${quoteName(nspname)} CASCADE`);
      out.success(`Dropped schema ${nspname}`);
    }
  }

  /** What the data needs to exist first. */
  private async createStructure({ owner, admin }: TargetClients, plan: MigrationPlan): Promise<void> {
    await this.runner.run(owner, 'Creating schemas', plan.schemas);
    await this.createExtensions(admin, plan);
    await this.runner.run(owner, 'Creating types and functions', plan.types, { retry: true });
    await this.runner.run(owner, 'Creating sequences', plan.sequences);
    await this.runner.run(owner, 'Creating tables', plan.tables, { retry: true });
    await this.runner.run(owner, 'Linking sequences to columns', plan.sequenceOwners);
  }

  private async createExtensions(admin: pg.Client, { extensions }: MigrationPlan): Promise<void> {
    if (!extensions.length) return;
    const { rows } = await admin.query<{ name: string }>('select name from pg_available_extensions');
    const available = new Set(rows.map((r) => r.name));
    for (const e of extensions.filter((e) => !available.has(e.extension)))
      out.warn(`Extension "${e.extension}" is not installed on the target server, skipped`);
    await this.runner.run(
      admin,
      'Creating extensions',
      extensions.filter((e) => available.has(e.extension)),
    );
  }

  private async copyRows(tables: DataTable[], snapshot: string | null): Promise<number> {
    if (!tables.length) return 0;
    const { source, target } = this.setup;
    printStep('Copying data', tables.length);
    const { rows, failures } = await copyData({ source, target, tables, jobs: this.options.jobs, snapshot });
    this.runner.failures.push(...failures);
    out.success(`${formatCount(rows)} rows copied`);
    return rows;
  }

  /** What is faster, or only possible, once the data is there. */
  private async finishStructure(owner: pg.Client, plan: MigrationPlan, withData: boolean): Promise<void> {
    await this.runner.run(owner, 'Adding primary keys, unique and check constraints', plan.constraints);
    await this.runner.run(owner, 'Creating indexes', plan.indexes);
    await this.runner.run(owner, 'Adding foreign keys', plan.foreignKeys);
    await this.runner.run(owner, 'Creating views', plan.views, { retry: true });
    await this.runner.run(owner, 'Creating materialized view indexes', plan.viewIndexes);
    if (withData) await this.runner.run(owner, 'Refreshing materialized views', plan.viewRefreshes, { retry: true });
    await this.runner.run(owner, 'Creating triggers', plan.triggers);
    await this.runner.run(owner, 'Applying row level security', plan.security);
    if (!withData) return;
    await this.runner.run(owner, 'Restoring sequence values', plan.sequenceValues);
    await this.runner.run(owner, 'Analyzing the target', [{ name: 'analyze', sql: 'ANALYZE' }]);
  }

  private report(plan: MigrationPlan, rows: number, mismatches: number): number {
    const { failures } = this.runner;
    const table: Row[] = [['Target', describeServer(this.setup.target)]];
    if (!this.options.schemaOnly)
      table.push(['Data', `${formatCount(rows)} rows in ${pluralize(plan.dataTables.length, 'table')}`]);
    if (this.backupFile) table.push(['Backup', this.backupFile]);
    table.push(['Time', formatDuration(Date.now() - this.started)]);

    if (!failures.length && !mismatches) {
      out.heading('Done');
      out.line(keyValueTable(table));
      return EXIT.ok;
    }
    if (failures.length) table.push(['Failed', c.warn(pluralize(failures.length, 'statement'))]);
    if (mismatches) table.push(['Different row count', c.warn(pluralize(mismatches, 'table'))]);
    if (failures.length) table.push(['Details', writeFailures(failures)]);
    out.heading('Finished with problems');
    out.line(keyValueTable(table));
    return EXIT.failed;
  }
}

/** Start a read-only transaction and share its snapshot with the copy workers. Null when the server cannot. */
async function startSnapshot(source: pg.Client): Promise<string | null> {
  const begin = 'BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY';
  await source.query(begin);
  try {
    return (await source.query<{ id: string }>('select pg_export_snapshot() as id')).rows[0]!.id;
  } catch (err) {
    out.warn(`Cannot share a snapshot (${(err as Error).message}); rows written during the copy may be missed`);
    await source.query('ROLLBACK');
    await source.query(begin);
    return null;
  }
}

/** Compare row counts. The source is counted in the snapshot that was copied. */
async function countMismatches(source: pg.Client, target: pg.Client, tables: DataTable[]): Promise<number> {
  if (!tables.length) return 0;
  printStep('Comparing row counts');
  let mismatches = 0;
  for (const table of tables) {
    const sql = `select count(*)::text as n from only ${qualifiedName(table.schema, table.name)}`;
    const count = async (client: pg.Client): Promise<string> => (await client.query<{ n: string }>(sql)).rows[0]!.n;
    const expected = await count(source);
    const got = await count(target).catch((err: Error) => `error: ${err.message}`);
    if (expected === got) continue;
    mismatches++;
    out.warn(`${table.schema}.${table.name}: source ${expected}, target ${got}`);
  }
  if (!mismatches) out.success(`All ${pluralize(tables.length, 'table')} match`);
  return mismatches;
}

/** Write the failed statements to a file, so they can be fixed and run by hand. */
function writeFailures(failures: Failure[]): string {
  const file = `migration-errors-${new Date().toISOString().replace(/[:.]/g, '-')}.sql`;
  const blocks = failures.map(
    (f) => `-- [${f.step}] ${f.name}\n-- ERROR: ${f.error.replace(/\n/g, '\n-- ')}\n${f.sql ? `${f.sql};` : ''}\n`,
  );
  writeFileSync(file, blocks.join('\n'));
  return file;
}
