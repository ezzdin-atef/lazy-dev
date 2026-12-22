import type pg from 'pg';
import { usageError } from '#shared/cli/options.ts';
import { EXIT } from '#shared/cli/program.ts';
import { AppError } from '#shared/errors.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, out } from '#shared/ui/theme.ts';
import { formatCount, pluralize } from '#shared/utils/format.ts';
import { renderCsv, renderMarkdown, renderRecords, renderRows, renderWide, type Row } from '../prompts/rows-view.ts';
import {
  renderStructure,
  STRUCTURE_COLUMNS,
  structureRows,
  TABLE_COLUMNS,
  TABLE_NUMERIC,
  tableRows,
} from '../prompts/tables-view.ts';
import { resolveServerUrl } from '../saved-servers.ts';
import { loginDatabase, parseDbUrl } from '../services/connection.ts';
import {
  connectReadOnly,
  countRows,
  describeTable,
  fetchJsonRows,
  fetchRows,
  listSchemas,
  listTables,
  numericColumns,
  primaryKeyOrder,
  type RowsQuery,
  type TableInfo,
} from '../services/explore.ts';

export const FORMATS = ['table', 'wide', 'record', 'json', 'csv', 'markdown'] as const;
export type Format = (typeof FORMATS)[number];

export interface ShowOptions {
  server?: string;
  database?: string;
  table?: string;
  structure?: boolean;
  columns?: string[];
  where?: string;
  sort?: string;
  desc?: boolean;
  limit: number;
  page: number;
  format: Format;
  width?: number;
}

/** Print the tables of a database, or the rows or structure of one table, and stop. */
export async function showWorkflow(options: ShowOptions, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const given = options.server ?? env.SOURCE_DATABASE_URL;
  if (!given) throw usageError('No server', 'Pass --server <url or saved name>, or set SOURCE_DATABASE_URL.');
  if (!options.table && (options.structure || options.columns || options.where || options.sort || options.desc))
    throw usageError('No table', 'Add --table <name>. Without it, the tables of the database are listed.');
  if (options.where?.includes(';')) throw usageError('--where takes one condition', 'Leave out the ";".');

  const server = parseDbUrl(resolveServerUrl(given), 'Connection');
  const database = options.database ?? loginDatabase(server);
  stopWhenPipeCloses();
  const client = await withSpinner(`Opening ${database}`, () => connectReadOnly(server, database));
  try {
    const tables = await allTables(client);
    if (!options.table) showTables(tables, database, options);
    else {
      const table = findTable(tables, options.table, database);
      if (options.structure) await showStructure(client, table, options);
      else await showRows(client, table, options);
    }
    return EXIT.ok;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** "show ... | head" closes the pipe early. That is not an error. */
function stopWhenPipeCloses(): void {
  process.stdout.once('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(EXIT.ok);
    throw err;
  });
}

const isPiped = (): boolean => !process.stdout.isTTY;

/** With a pipe, e.g. to less, stderr often still knows the size of the terminal. */
const widthOf = (options: ShowOptions): number =>
  options.width ?? (process.stdout.columns || process.stderr.columns || Number(process.env.COLUMNS) || 120);

const isReadable = (format: Format): boolean => ['table', 'wide', 'record'].includes(format);

/** About the data, not part of it: kept out of json, csv and markdown. */
function note(text: string, format: Format): void {
  if (isReadable(format)) out.line(c.dim(text));
  else process.stderr.write(`${text}\n`);
}

async function allTables(client: pg.Client): Promise<TableInfo[]> {
  const tables: TableInfo[] = [];
  for (const schema of await listSchemas(client)) tables.push(...(await listTables(client, schema.name)));
  return tables;
}

/** "users" or "sales.users". Upper and lower case only matter when several tables match. */
export function findTable(tables: TableInfo[], wanted: string, database: string): TableInfo {
  const same = (test: (name: string) => boolean): TableInfo[] =>
    tables.filter((t) => test(t.name) || test(`${t.schema}.${t.name}`));
  const exact = same((name) => name === wanted);
  const matches = exact.length ? exact : same((name) => name.toLowerCase() === wanted.toLowerCase());
  if (matches.length === 1) return matches[0]!;
  const names = (list: TableInfo[]): string => list.map((t) => `${t.schema}.${t.name}`).join(', ');
  if (matches.length) throw usageError(`Several tables are called "${wanted}"`, `Use one of: ${names(matches)}`);
  const close = same((name) => name.toLowerCase().includes(wanted.toLowerCase())).slice(0, 8);
  throw usageError(
    `No table "${wanted}" in ${database}`,
    close.length ? `Did you mean: ${names(close)}` : 'Leave out --table to list every table.',
  );
}

/** The real name of a column typed by the user. */
function findColumn(all: string[], wanted: string): string {
  const name = all.find((n) => n === wanted) ?? all.find((n) => n.toLowerCase() === wanted.toLowerCase());
  if (name === undefined) throw usageError(`No column "${wanted}"`, `The columns are: ${all.join(', ')}`);
  return name;
}

/** Accepts id,email and "id email": PowerShell can turn the first into the second. */
export function pickColumns(all: string[], given: string[] | undefined): string[] {
  if (!given) return all;
  const names = given.flatMap((text) => (all.includes(text) ? [text] : text.split(/[,\s]+/).filter(Boolean)));
  if (!names.length) return all;
  return [...new Set(names.map((name) => findColumn(all, name)))];
}

function showTables(tables: TableInfo[], database: string, options: ShowOptions): void {
  const { format } = options;
  if (format === 'json') {
    out.line(JSON.stringify(tables, null, 2));
    return;
  }
  if (!tables.length) return note(`No tables in ${database}. "pg-migrate databases" lists the databases.`, format);
  if (format === 'table') out.heading(database);
  out.line(renderData(TABLE_COLUMNS, tableRows(tables), 1, TABLE_NUMERIC, options));
  note(pluralize(tables.length, 'table'), format);
}

async function showStructure(client: pg.Client, table: TableInfo, options: ShowOptions): Promise<void> {
  const structure = await describeTable(client, table.schema, table.name);
  if (options.format === 'json') out.line(JSON.stringify(structure, null, 2));
  else if (options.format === 'table') {
    out.heading(`${table.schema}.${table.name}`);
    out.line(renderStructure(structure, widthOf(options), { ascii: isPiped(), moreHint: 'use --format record' }));
  } else out.line(renderData(STRUCTURE_COLUMNS, structureRows(structure), 1, new Set(), options));
}

async function showRows(client: pg.Client, table: TableInfo, options: ShowOptions): Promise<void> {
  const { schema, name } = table;
  const { format, where } = options;
  const structure = await describeTable(client, schema, name);
  const all = structure.columns.map((col) => col.name);
  const descending = options.desc ?? false;
  const orderBy = options.sort
    ? [{ column: findColumn(all, options.sort), descending }]
    : primaryKeyOrder(structure.columns).map((o) => ({ ...o, descending }));
  if (descending && !orderBy.length) throw usageError(`${name} has no primary key`, 'Add --sort <column> to --desc.');
  const query: RowsQuery = {
    columns: pickColumns(all, options.columns),
    filter: where,
    orderBy,
    limit: options.limit,
    offset: (options.page - 1) * options.limit,
  };

  let shown: number;
  let text: string;
  let total: number | null;
  const from = query.offset + 1;
  try {
    if (format === 'json') {
      const rows = await fetchJsonRows(client, schema, name, query);
      shown = rows.length;
      text = shown ? `[\n${rows.map((row) => `  ${row}`).join(',\n')}\n]` : '[]';
    } else {
      const rows = await fetchRows(client, schema, name, query);
      shown = rows.length;
      text = renderData(query.columns, rows, from, numericColumns(structure.columns), options);
    }
    total = await countRows(client, schema, name, where);
  } catch (err) {
    if (!where) throw err;
    throw new AppError('USAGE', `The query failed: ${(err as Error).message}`, {
      hint: `Check --where: ${where}`,
    });
  }

  const readable = isReadable(format);
  if (readable) out.heading(`${schema}.${name}${where ? c.dim(`  where ${where}`) : ''}`);
  if (shown || !readable) out.line(text);
  if (!shown) return note(options.page > 1 ? 'No more rows.' : 'No rows.', format);
  const to = query.offset + shown;
  const of = total === null ? 'many (counting took too long)' : formatCount(total);
  const more = total === null ? shown === query.limit : to < total;
  const next = more ? `  (next: --page ${options.page + 1})` : '';
  note(`Rows ${formatCount(from)}-${formatCount(to)} of ${of}${next}`, format);
}

function renderData(columns: string[], rows: Row[], first: number, numeric: Set<string>, options: ShowOptions): string {
  const ascii = isPiped();
  switch (options.format) {
    case 'csv':
      return renderCsv(columns, rows);
    case 'markdown':
      return renderMarkdown(columns, rows, numeric);
    case 'wide':
      return renderWide(columns, rows, first, widthOf(options), { ascii, numeric });
    case 'record':
      return renderRecords(columns, rows, first, widthOf(options), ascii);
    default:
      return renderRows(columns, rows, first, widthOf(options), {
        ascii,
        numeric,
        moreHint: 'use --columns, --format wide or --format record',
      });
  }
}
