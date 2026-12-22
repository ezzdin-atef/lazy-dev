import type pg from 'pg';
import { EXIT } from '#shared/cli/program.ts';
import { isCancel } from '#shared/errors.ts';
import { ask, choose, chooseMany, requireInteractive, searchChoose, Separator } from '#shared/ui/prompts.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { displayWidth, formatCount, padEnd, pluralize } from '#shared/utils/format.ts';
import { askServer, openServer } from '../prompts/server.prompt.ts';
import {
  prettyJson,
  renderCsv,
  renderMarkdown,
  renderRecord,
  renderRecords,
  renderRows,
  renderWide,
  type Row,
} from '../prompts/rows-view.ts';
import { describeEstimate, KIND_LABEL, renderStructure } from '../prompts/tables-view.ts';
import { resolveServerUrl } from '../saved-servers.ts';
import type { DbServer } from '../services/connection.ts';
import { listDatabases } from '../services/databases.ts';
import type { Format } from './show.ts';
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
  type TableStructure,
} from '../services/explore.ts';

export interface BrowseOptions {
  server?: string;
  database?: string;
}

const BACK = { name: c.dim(`${icon.back} Back`), value: 'back' as const };
/** One less than the terminal: some terminals wrap a line that fills it exactly. */
const width = (): number => (process.stdout.columns || 120) - 1;
/** Pad every text to the longest one (up to 40), so what follows lines up. */
function aligner(texts: string[]): (text: string) => string {
  const longest = Math.min(40, Math.max(0, ...texts.map(displayWidth)));
  return (text) => padEnd(text, longest);
}
const pageRows = (): number => Math.max(5, Math.min(50, (process.stdout.rows || 30) - 20));

/** Walk a server: databases, schemas, tables, then the rows of a table. Read-only. */
export async function browseWorkflow(options: BrowseOptions = {}): Promise<number> {
  requireInteractive('The database navigator');
  const server = options.server
    ? await openServer(resolveServerUrl(options.server), 'Connection')
    : await askServer('Connection');
  return browseServer(server, options.database);
}

/** The databases of one server, to pick one and look inside. `database` opens that one first. */
export async function browseServer(start: DbServer, database?: string): Promise<number> {
  let server = start;
  if (database) await stay(() => browseDatabase(server, database));

  for (;;) {
    const databases = (await listDatabases(server)).filter((d) => d.canConnect);
    out.heading(`${icon.server}${server.user}@${server.host}:${server.port}`);
    const name = aligner(databases.map((d) => d.name));
    const size = aligner(databases.map((d) => d.size ?? ''));
    const picked = await choose<string>(
      'Which database?',
      [
        ...databases.map((d) => ({
          name: `${name(d.name)}  ${c.dim(`${size(d.size ?? '')}  owner ${d.owner}`)}`,
          value: d.name,
        })),
        new Separator(),
        { name: '🔌 Another connection', value: '\0other' },
        { name: '🚪 Done', value: '\0done' },
      ],
      server.database && databases.some((d) => d.name === server.database) ? { default: server.database } : {},
    );
    if (picked === '\0done') return EXIT.ok;
    if (picked === '\0other') server = await askServer('Connection');
    else await stay(() => browseDatabase(server, picked));
  }
}

async function browseDatabase(server: DbServer, database: string): Promise<void> {
  const client = await withSpinner(`Opening ${database}`, () => connectReadOnly(server, database));
  try {
    const schemas = await listSchemas(client);
    if (!schemas.length) return out.info(`${database} has no schemas you can see.`);
    // Most databases only use "public": skip the question then.
    if (schemas.length === 1) return await browseSchema(client, database, schemas[0]!.name, true);
    let last: string | undefined;
    for (;;) {
      out.heading(`📚 ${database}`);
      const picked = await choose<string>(
        'Which schema?',
        [
          ...schemas.map((s) => ({ name: `${s.name}  ${c.dim(pluralize(s.tables, 'table'))}`, value: s.name })),
          new Separator(),
          BACK,
        ],
        last ? { default: last } : {},
      );
      if (picked === 'back') return;
      last = picked;
      await stay(() => browseSchema(client, database, picked, false));
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function browseSchema(client: pg.Client, database: string, schema: string, only: boolean): Promise<void> {
  const tables = await listTables(client, schema);
  const name = aligner(tables.map((t) => t.name));
  const estimate = aligner(tables.map(describeEstimate));
  const size = aligner(tables.map((t) => t.size));
  for (;;) {
    out.heading(`📚 ${database}${c.dim(' / ')}${schema}  ${c.dim(pluralize(tables.length, 'table'))}`);
    if (!tables.length) {
      out.info('No tables here.');
      return;
    }
    const picked = await searchChoose<TableInfo | 'back'>(
      'Which table? (type to search)',
      tables.map((t) => ({
        name: `${name(t.name)}  ${c.dim(`${estimate(describeEstimate(t))}  ${size(t.size)}  ${KIND_LABEL[t.kind]}`)}`,
        value: t,
        keywords: t.kind,
      })),
      { pinned: [{ ...BACK, name: c.dim(`${icon.back} ${only ? 'Back to the databases' : 'Back to the schemas'}`) }] },
    );
    if (picked === 'back') return;
    await stay(() => browseTable(client, picked));
  }
}

async function browseTable(client: pg.Client, table: TableInfo): Promise<void> {
  const structure = await describeTable(client, table.schema, table.name);
  let last: 'rows' | 'structure' | undefined;
  for (;;) {
    out.heading(`📄 ${table.schema}.${table.name}  ${c.dim(`${pluralize(structure.columns.length, 'column')}`)}`);
    const picked = await choose(
      'Show:',
      [
        { name: '🧾 Rows', value: 'rows' as const },
        { name: '🧱 Structure (columns, indexes, keys)', value: 'structure' as const },
        new Separator(),
        BACK,
      ],
      last ? { default: last } : {},
    );
    if (picked === 'back') return;
    last = picked;
    if (picked === 'structure') out.line(renderStructure(structure, width()));
    else await browseRows(client, table, structure);
  }
}

type RowAction =
  'next' | 'previous' | 'first' | 'last' | 'open' | 'format' | 'filter' | 'unfilter' | 'sort' | 'columns' | 'back';

const FORMAT_CHOICES: Array<{ name: string; value: Format }> = [
  { name: `Table          ${c.dim('the columns that fit, long text cut')}`, value: 'table' },
  { name: `Wide table     ${c.dim('every column, in several tables below each other')}`, value: 'wide' },
  { name: `Records        ${c.dim('one block per row, full values')}`, value: 'record' },
  { name: `JSON           ${c.dim('indented, with real numbers and booleans')}`, value: 'json' },
  { name: `CSV            ${c.dim('for spreadsheets')}`, value: 'csv' },
  { name: `Markdown       ${c.dim('for issues and docs')}`, value: 'markdown' },
];

/** The last format picked, offered first for the next table. */
let lastFormat: Format = 'table';

async function askFormat(): Promise<Format> {
  lastFormat = await choose('How do you want to see the rows?', FORMAT_CHOICES, { default: lastFormat });
  return lastFormat;
}

/** Fewer rows per page when each one takes many lines. */
const rowsPerPage = (format: Format): number =>
  format === 'record' || format === 'json' ? 5 : format === 'wide' ? Math.min(10, pageRows()) : pageRows();

/** One page at a time, with paging, a filter, sorting, column choice and a full view of one row. */
async function browseRows(client: pg.Client, table: TableInfo, structure: TableStructure): Promise<void> {
  const all = structure.columns.map((col) => col.name);
  const primaryKey = primaryKeyOrder(structure.columns);
  const numeric = numericColumns(structure.columns);
  let format = await askFormat();
  const query: RowsQuery = { columns: all, orderBy: primaryKey, limit: rowsPerPage(format), offset: 0 };
  let total = await countRows(client, table.schema, table.name);
  let action: RowAction = 'next';

  for (;;) {
    let rows: Row[];
    let json: string[] = [];
    try {
      rows = await fetchRows(client, table.schema, table.name, query);
      if (format === 'json') json = await fetchJsonRows(client, table.schema, table.name, query);
    } catch (err) {
      if (!query.filter) throw err;
      out.fail(`The filter did not work: ${(err as Error).message}`);
      query.filter = undefined;
      query.offset = 0;
      total = await countRows(client, table.schema, table.name);
      continue;
    }
    printPage(table, query, rows, total, () => renderPage(format, query, rows, json, numeric));

    const atEnd = total === null ? rows.length < query.limit : query.offset + rows.length >= total;
    const lastOffset = total === null ? null : Math.max(0, Math.floor((total - 1) / query.limit) * query.limit);
    const choices = [
      { name: '▶  Next page', value: 'next' as const, disabled: atEnd },
      { name: '◀  Previous page', value: 'previous' as const, disabled: query.offset === 0 },
      { name: '⏮  First page', value: 'first' as const, disabled: query.offset === 0 },
      { name: '⏭  Last page', value: 'last' as const, disabled: lastOffset === null || query.offset === lastOffset },
      { name: '🔎 Open a row (every column, full values)', value: 'open' as const, disabled: !rows.length },
      {
        name: `🎨 Format${c.dim(' (table, wide table, records, JSON, CSV, Markdown)')}`,
        value: 'format' as const,
      },
      { name: `🧮 Filter${query.filter ? c.dim(` (now: ${query.filter})`) : ''}`, value: 'filter' as const },
      ...(query.filter ? [{ name: '✖  Clear the filter', value: 'unfilter' as const }] : []),
      {
        name: `↕  Sort${query.orderBy.length ? c.dim(` (now: ${describeOrder(query)})`) : ''}`,
        value: 'sort' as const,
      },
      { name: `📑 Columns to show${c.dim(` (${query.columns.length} of ${all.length})`)}`, value: 'columns' as const },
      new Separator(),
      { name: c.dim(`${icon.back} Back`), value: 'back' as const },
    ];
    // Enter repeats the last move, unless that one is not possible any more.
    const usable = choices.some((ch) => !(ch instanceof Separator) && ch.value === action && !ch.disabled);
    action = await choose<RowAction>('Rows:', choices, { default: usable ? action : 'back' });

    switch (action) {
      case 'back':
        return;
      case 'next':
        query.offset += query.limit;
        break;
      case 'previous':
        query.offset = Math.max(0, query.offset - query.limit);
        break;
      case 'first':
        query.offset = 0;
        break;
      case 'last':
        query.offset = lastOffset ?? query.offset;
        break;
      case 'open':
        await openRow(client, table, query, rows, all);
        break;
      case 'format':
        format = await askFormat();
        query.limit = rowsPerPage(format);
        query.offset = Math.floor(query.offset / query.limit) * query.limit;
        break;
      case 'filter': {
        query.filter = await askFilter(query.filter);
        query.offset = 0;
        // A broken filter is reported by the next page.
        total = await countRows(client, table.schema, table.name, query.filter).catch(() => null);
        break;
      }
      case 'unfilter':
        query.filter = undefined;
        query.offset = 0;
        total = await countRows(client, table.schema, table.name);
        break;
      case 'sort':
        query.orderBy = await askOrder(all, primaryKey);
        query.offset = 0;
        break;
      case 'columns':
        query.columns = await chooseMany(
          'Which columns? (space = tick, a = all)',
          all.map((name) => ({ name, value: name, checked: query.columns.includes(name) })),
        );
        break;
    }
  }
}

function describeOrder(query: RowsQuery): string {
  return query.orderBy.map((o) => `${o.column}${o.descending ? ' desc' : ''}`).join(', ');
}

function printPage(table: TableInfo, query: RowsQuery, rows: Row[], total: number | null, render: () => string): void {
  const from = query.offset + 1;
  const to = query.offset + rows.length;
  const of = total === null ? 'many (counting took too long)' : formatCount(total);
  out.heading(`📄 ${table.schema}.${table.name}${query.filter ? c.dim(`  where ${query.filter}`) : ''}`);
  if (!rows.length) {
    out.info(query.offset ? 'No more rows.' : 'No rows.');
    return;
  }
  out.line(render());
  out.line(c.dim(`Rows ${formatCount(from)}-${formatCount(to)} of ${of}`));
}

function renderPage(format: Format, query: RowsQuery, rows: Row[], json: string[], numeric: Set<string>): string {
  const { columns } = query;
  const first = query.offset + 1;
  switch (format) {
    case 'table':
      return renderRows(columns, rows, first, width(), { numeric });
    case 'wide':
      return renderWide(columns, rows, first, width(), { numeric });
    case 'record':
      return renderRecords(columns, rows, first, width());
    case 'json':
      return `[\n${json.map((row) => prettyJson(row).replace(/^/gm, '  ')).join(',\n')}\n]`;
    case 'csv':
      return renderCsv(columns, rows);
    case 'markdown':
      return renderMarkdown(columns, rows, numeric);
  }
}

async function openRow(
  client: pg.Client,
  table: TableInfo,
  query: RowsQuery,
  rows: Row[],
  all: string[],
): Promise<void> {
  const first = query.offset + 1;
  const label = (row: Row): string =>
    query.columns
      .slice(0, 3)
      .map((name) => row[name] ?? 'NULL')
      .join('  ')
      .slice(0, 80);
  const index = await choose<number>(
    'Which row?',
    rows.map((row, i) => ({ name: `${c.dim(String(first + i))}  ${label(row)}`, value: i })),
  );
  // The page may only have some columns: read the whole row again.
  const [full] = await fetchRows(client, table.schema, table.name, {
    ...query,
    columns: all,
    limit: 1,
    offset: query.offset + index,
  });
  out.heading(`Row ${first + index} of ${table.schema}.${table.name}`);
  out.line(renderRecord(full ?? rows[index]!, all, width()));
}

async function askFilter(current: string | undefined): Promise<string | undefined> {
  out.line(c.dim(`A SQL condition, e.g.  email like '%@gmail.com'   or   created_at > now() - interval '7 days'`));
  const filter = await ask('where', {
    ...(current ? { default: current } : {}),
    validate: (v) => !v.includes(';') || 'Only one condition: leave out the ";".',
  });
  return filter || undefined;
}

async function askOrder(columns: string[], primaryKey: RowsQuery['orderBy']): Promise<RowsQuery['orderBy']> {
  const column = await searchChoose<string>(
    'Sort by which column? (type to search)',
    columns.map((name) => ({ name, value: name })),
    { pinned: [{ name: c.dim(primaryKey.length ? 'Primary key (default)' : 'No order'), value: '\0default' }] },
  );
  if (column === '\0default') return primaryKey;
  const descending = await choose('Direction:', [
    { name: 'Ascending (A-Z, 0-9, oldest first)', value: false },
    { name: 'Descending (Z-A, 9-0, newest first)', value: true },
  ]);
  return [{ column, descending }];
}

/** Show a failure, e.g. no right to read a table, and stay where the user was. Ctrl+C still leaves. */
async function stay(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (isCancel(err)) throw err;
    out.fail(err instanceof Error ? err.message : String(err));
  }
}
