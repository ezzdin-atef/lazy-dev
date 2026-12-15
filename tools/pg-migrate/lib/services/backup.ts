import { randomBytes } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import type pg from 'pg';
import copyStreams from 'pg-copy-streams';
import { c, out } from '#shared/ui/theme.ts';
import { formatBytes, formatCount, formatDuration, pluralize } from '#shared/utils/format.ts';
import { VERSION } from '#shared/version.ts';
import { describeServer, type DbServer } from './connection.ts';
import type { DataTable, MigrationPlan, Statement } from './migration-plan.ts';
import { qualifiedName, quoteName } from './sql.ts';

/** A name that is safe as a file or folder name. */
export const slugify = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60) || 'backup';

/** A new folder for each backup, e.g. backups/my-app-3f9a1c */
export const newBackupFolder = (project: string, parent: string): string =>
  path.join(parent, `${slugify(project)}-${randomBytes(3).toString('hex')}`);

export interface BackupOptions {
  /** A connection inside the snapshot that is migrated, so the backup is exactly what gets copied. */
  client: pg.Client;
  source: DbServer;
  schemas: string[];
  plan: MigrationPlan;
  folder: string;
  project: string;
  consistentSnapshot: boolean;
}

/** Write <folder>/<database>.sql (structure and data, restore it with psql) and backup.json. Returns the file. */
export async function backUpSource(opts: BackupOptions): Promise<string> {
  const { client, source, schemas, plan, folder, project } = opts;
  const started = new Date();
  await mkdir(folder, { recursive: true });
  const fileName = `${slugify(source.database)}.sql`;
  const file = path.join(folder, fileName);
  const restoreCommand = `psql "postgresql://USER:PASSWORD@HOST:5432/DBNAME" -f ${fileName}`;

  const writer = new SqlFileWriter(file);
  await writer.write(
    [
      `-- PostgreSQL backup created by pg-migrate v${VERSION}`,
      `-- Project : ${project}`,
      `-- Source  : ${describeServer(source)}`,
      `-- Created : ${started.toISOString()}`,
      `-- Schemas : ${schemas.join(', ')}`,
      '--',
      '-- Restore into an empty database:',
      `--   ${restoreCommand}`,
      '',
      "SET client_encoding = 'UTF8';",
      'SET standard_conforming_strings = on;',
      'SET check_function_bodies = off;',
      'SET client_min_messages = warning;',
      "SELECT pg_catalog.set_config('search_path', '', false);",
      '',
    ].join('\n'),
  );

  // The order of the migration: structure, data, then what is faster or only possible after the data.
  await writer.section('Schemas', plan.schemas);
  await writer.section('Extensions', plan.extensions);
  await writer.section('Types and functions', plan.types);
  await writer.section('Sequences', plan.sequences);
  await writer.section('Tables', plan.tables);
  await writer.section('Sequence ownership', plan.sequenceOwners);
  const tables = plan.dataTables.filter((t) => t.columns.length);
  const rows = await writer.data(client, tables);
  await writer.section('Constraints', plan.constraints);
  await writer.section('Indexes', plan.indexes);
  await writer.section('Foreign keys', plan.foreignKeys);
  await writer.section('Views', plan.views);
  await writer.section('Materialized view indexes', plan.viewIndexes);
  await writer.section('Materialized view data', plan.viewRefreshes);
  await writer.section('Triggers', plan.triggers);
  await writer.section('Row level security', plan.security);
  await writer.section('Sequence values', plan.sequenceValues);
  await writer.close();

  const { size: bytes } = await stat(file);
  const details = {
    project,
    createdAt: started.toISOString(),
    tool: `pg-migrate v${VERSION}`,
    source: { host: source.host, port: source.port, database: source.database, user: source.user },
    consistentSnapshot: opts.consistentSnapshot,
    schemas,
    file: fileName,
    bytes,
    tables: tables.length,
    rows,
    restore: restoreCommand,
  };
  await writeFile(path.join(folder, 'backup.json'), `${JSON.stringify(details, null, 2)}\n`);

  const took = formatDuration(Date.now() - started.getTime());
  out.success(
    `Backup saved: ${formatBytes(bytes)}, ${pluralize(tables.length, 'table')}, ${formatCount(rows)} rows (${took})`,
  );
  out.line(c.dim(`  ${file}`));
  return file;
}

class SqlFileWriter {
  private readonly file: WriteStream;
  private error: Error | undefined;

  constructor(path: string) {
    this.file = createWriteStream(path);
    // Without a listener a full disk would crash the process instead of failing the backup.
    this.file.on('error', (err) => (this.error = err));
  }

  async write(text: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      if (this.error) return reject(this.error);
      this.file.write(text, (err) => (err ? reject(err) : resolve()));
    });
  }

  async section(title: string, statements: Statement[]): Promise<void> {
    if (!statements.length) return;
    await this.write(`\n-- ==== ${title} ====\n\n`);
    for (const s of statements) await this.write(`-- ${s.name}\n${s.sql.trimEnd()};\n\n`);
  }

  /** The rows of every table, as COPY blocks. Returns how many there were. */
  async data(client: pg.Client, tables: DataTable[]): Promise<number> {
    if (tables.length) await this.write('\n-- ==== Data ====\n\n');
    let total = 0;
    for (const [i, table] of tables.entries()) {
      const columns = table.columns.map(quoteName).join(', ');
      const name = qualifiedName(table.schema, table.name);
      await this.write(`-- data ${table.schema}.${table.name}\nCOPY ${name} (${columns}) FROM stdin;\n`);
      const stream = client.query(copyStreams.to(`COPY ${name} (${columns}) TO STDOUT`));
      await new Promise<void>((resolve, reject) => {
        stream.once('error', reject);
        this.file.once('error', reject);
        stream.once('end', () => {
          this.file.off('error', reject);
          resolve();
        });
        stream.pipe(this.file, { end: false });
      });
      await this.write('\\.\n\n');
      const rows = stream.rowCount ?? 0;
      total += rows;
      out.info(`${c.dim(`[${i + 1}/${tables.length}]`)} ${table.schema}.${table.name}: ${pluralize(rows, 'row')}`);
    }
    return total;
  }

  async close(): Promise<void> {
    if (this.error) throw this.error;
    this.file.end();
    await finished(this.file);
  }
}
