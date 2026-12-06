// Download a plain-SQL backup of the source (structure + data) into
//   <backups dir>/<project>-<short hash>/
// The dump is read inside the same snapshot as the migration, so it matches exactly what
// gets copied. Restore it with psql (see the header of the .sql file or backup.json).

import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import copyStreams from 'pg-copy-streams';
import { describe } from './connection.js';
import { VERSION, c, fmtBytes, fmtDuration, fmtNum, log, plural, qi, qn } from '../../../shared/util.js';

const { to: copyTo } = copyStreams;

export const slugify = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60) || 'backup';

// Folder name: project slug + 6-char random hash, e.g. backups/my-app-3f9a1c
export const newBackupDir = (project, base = 'backups') => join(base, `${slugify(project)}-${randomBytes(3).toString('hex')}`);

export async function backupSource({ client, source, model, plan, dir, project, snapshot }) {
  const started = Date.now();
  await mkdir(dir, { recursive: true });
  const fileName = `${slugify(source.database)}.sql`;
  const file = join(dir, fileName);
  const out = createWriteStream(file);
  let streamError = null;
  out.on('error', (err) => (streamError = err));

  const write = (text) =>
    new Promise((resolve, reject) => {
      if (streamError) return reject(streamError);
      if (out.write(text)) resolve();
      else out.once('drain', resolve);
    });
  const writeSection = async (title, stmts) => {
    if (!stmts.length) return;
    await write(`\n-- ==== ${title} ====\n\n`);
    for (const s of stmts) await write(`-- ${s.name}\n${s.sql.trimEnd()};\n\n`);
  };

  const restoreCmd = `psql "postgresql://USER:PASSWORD@HOST:5432/DBNAME" -f ${fileName}`;
  await write(
    [
      `-- PostgreSQL backup created by pg-migrate v${VERSION}`,
      `-- Project : ${project}`,
      `-- Source  : ${describe(source)}`,
      `-- Created : ${new Date().toISOString()}`,
      `-- Schemas : ${model.schemas.join(', ')}`,
      '--',
      '-- Restore into an empty database:',
      `--   ${restoreCmd}`,
      '',
      "SET client_encoding = 'UTF8';",
      'SET standard_conforming_strings = on;',
      'SET check_function_bodies = off;',
      'SET client_min_messages = warning;',
      "SELECT pg_catalog.set_config('search_path', '', false);",
      '',
    ].join('\n'),
  );

  // Same order the migration uses: structure, data, then constraints/indexes/etc.
  await writeSection('Schemas', plan.schemas);
  await writeSection('Extensions', plan.extensions);
  await writeSection('Types and functions', plan.types);
  await writeSection('Sequences', plan.sequences);
  await writeSection('Tables', plan.tables);
  await writeSection('Sequence ownership', plan.ownedBy);

  let rows = 0;
  const tables = plan.dataTables.filter((t) => t.columns.length);
  if (tables.length) await write('\n-- ==== Data ====\n\n');
  for (const [i, t] of tables.entries()) {
    const cols = t.columns.map(qi).join(', ');
    const name = qn(t.schema, t.name);
    await write(`-- data ${t.schema}.${t.name}\nCOPY ${name} (${cols}) FROM stdin;\n`);
    const stream = client.query(copyTo(`COPY ${name} (${cols}) TO STDOUT`));
    await new Promise((resolve, reject) => {
      const fail = (err) => reject(err);
      stream.once('error', fail);
      out.once('error', fail);
      stream.once('end', () => {
        out.off('error', fail);
        resolve();
      });
      stream.pipe(out, { end: false });
    });
    await write('\\.\n\n');
    rows += stream.rowCount ?? 0;
    log.info(`${c.dim(`[${i + 1}/${tables.length}]`)} ${t.schema}.${t.name}: ${plural(stream.rowCount ?? 0, 'row')}`);
  }

  await writeSection('Constraints', plan.constraints);
  await writeSection('Indexes', plan.indexes);
  await writeSection('Foreign keys', plan.foreignKeys);
  await writeSection('Views', plan.views);
  await writeSection('Materialized view indexes', plan.viewIndexes);
  await writeSection('Materialized view data', plan.refresh);
  await writeSection('Triggers', plan.triggers);
  await writeSection('Row level security', plan.security);
  await writeSection('Sequence values', plan.setvals);

  await new Promise((resolve, reject) => out.end((err) => (err || streamError ? reject(err || streamError) : resolve())));
  const bytes = (await stat(file)).size;

  await writeFile(
    join(dir, 'backup.json'),
    `${JSON.stringify(
      {
        project,
        createdAt: new Date(started).toISOString(),
        tool: `pg-migrate v${VERSION}`,
        source: { host: source.host, port: source.port, database: source.database, user: source.user },
        consistentSnapshot: !!snapshot,
        schemas: model.schemas,
        file: fileName,
        bytes,
        tables: tables.length,
        rows,
        restore: restoreCmd,
      },
      null,
      2,
    )}\n`,
  );

  log.ok(`Backup saved: ${fmtBytes(bytes)}, ${plural(tables.length, 'table')}, ${fmtNum(rows)} rows (${fmtDuration(Date.now() - started)})`);
  log.detail(file);
  return { dir, file, bytes, rows };
}
