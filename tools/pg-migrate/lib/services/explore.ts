import type pg from 'pg';
import { connect, type DbServer } from './connection.ts';
import { notInExtension } from './read-schema.ts';
import { qualifiedName, quoteName } from './sql.ts';

// Read-only queries for looking around a database. Nothing here changes anything.

export interface SchemaInfo {
  name: string;
  tables: number;
}

export type RelationKind = 'table' | 'partitioned' | 'view' | 'materialized view' | 'foreign table';

export interface TableInfo {
  schema: string;
  name: string;
  kind: RelationKind;
  /** The planner's estimate; -1 when never analyzed. */
  estimatedRows: number;
  /** e.g. "48 kB", including indexes and TOAST. */
  size: string;
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  /** Position in the primary key, null when not part of it. */
  primaryKey: number | null;
}

export interface IndexInfo {
  name: string;
  definition: string;
}

export interface TableStructure {
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  /** Constraints other than the primary key: unique, check, foreign keys. */
  constraints: Array<{ name: string; definition: string }>;
}

export interface RowsQuery {
  columns: string[];
  /** SQL condition typed by the user, without WHERE. */
  filter?: string | undefined;
  orderBy: Array<{ column: string; descending: boolean }>;
  limit: number;
  offset: number;
}

const KINDS: Record<string, RelationKind> = {
  r: 'table',
  p: 'partitioned',
  v: 'view',
  m: 'materialized view',
  f: 'foreign table',
};

/** A connection that can only read: every statement runs in a read-only transaction. */
export async function connectReadOnly(server: DbServer, database: string): Promise<pg.Client> {
  const client = await connect({ ...server, database }, database);
  try {
    await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
    await client.query("SET statement_timeout = '60s'");
  } catch (err) {
    await client.end().catch(() => undefined);
    throw err;
  }
  return client;
}

export async function listSchemas(client: pg.Client): Promise<SchemaInfo[]> {
  const { rows } = await client.query<{ name: string; tables: string }>(
    `select n.nspname as name, count(c.oid)::text as tables
     from pg_namespace n left join pg_class c on c.relnamespace = n.oid and c.relkind in ('r','p','v','m','f')
     where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') and n.nspname !~ '^pg_(toast_)?temp_'
       and ${notInExtension('pg_namespace', 'n.oid')}
     group by n.nspname order by n.nspname <> 'public', n.nspname`,
  );
  return rows.map((r) => ({ name: r.name, tables: Number(r.tables) }));
}

export async function listTables(client: pg.Client, schema: string): Promise<TableInfo[]> {
  const { rows } = await client.query<{ name: string; kind: string; est: string; size: string }>(
    `select c.relname as name, c.relkind::text as kind, c.reltuples::bigint::text as est,
            pg_size_pretty(pg_total_relation_size(c.oid)) as size
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and c.relkind in ('r','p','v','m','f') and not c.relispartition
       and ${notInExtension('pg_class', 'c.oid')}
     order by c.relname`,
    [schema],
  );
  return rows.map((r) => ({
    schema,
    name: r.name,
    kind: KINDS[r.kind] ?? 'table',
    estimatedRows: Number(r.est),
    size: r.size,
  }));
}

export async function describeTable(client: pg.Client, schema: string, table: string): Promise<TableStructure> {
  const oid = `(select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where n.nspname = $1 and c.relname = $2)`;
  const columns = await client.query<{
    name: string;
    type: string;
    notnull: boolean;
    default: string | null;
    pk: number | null;
  }>(
    `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as notnull,
            pg_get_expr(d.adbin, d.adrelid) as default,
            array_position(pk.conkey, a.attnum) as pk
     from pg_attribute a
     left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
     left join pg_constraint pk on pk.conrelid = a.attrelid and pk.contype = 'p'
     where a.attrelid = ${oid} and a.attnum > 0 and not a.attisdropped
     order by a.attnum`,
    [schema, table],
  );
  const indexes = await client.query<IndexInfo>(
    `select i.relname as name, pg_get_indexdef(i.oid) as definition
     from pg_index x join pg_class i on i.oid = x.indexrelid
     where x.indrelid = ${oid} order by i.relname`,
    [schema, table],
  );
  const constraints = await client.query<{ name: string; definition: string }>(
    `select conname as name, pg_get_constraintdef(oid) as definition from pg_constraint
     where conrelid = ${oid} and contype <> 'p' order by contype, conname`,
    [schema, table],
  );
  return {
    columns: columns.rows.map((r) => ({
      name: r.name,
      type: r.type,
      nullable: !r.notnull,
      default: r.default,
      primaryKey: r.pk,
    })),
    indexes: indexes.rows,
    constraints: constraints.rows,
  };
}

/** The SELECT for one page. Every value comes back as text, so any type can be shown. */
export function rowsSql(schema: string, table: string, query: RowsQuery): string {
  return selectSql(schema, table, query, (name) => `${quoteName(name)}::text as ${quoteName(name)}`);
}

function selectSql(schema: string, table: string, query: RowsQuery, column: (name: string) => string): string {
  const columns = query.columns.map(column).join(', ');
  const where = query.filter?.trim() ? ` where ${query.filter.trim()}` : '';
  const order = query.orderBy.length
    ? ` order by ${query.orderBy.map((o) => `${quoteName(o.column)}${o.descending ? ' desc' : ''}`).join(', ')}`
    : '';
  return `select ${columns || '*'} from ${qualifiedName(schema, table)}${where}${order} limit ${query.limit} offset ${query.offset}`;
}

/** The same page, each row as JSON text. PostgreSQL writes it, so numbers keep every digit and json stays json. */
export async function fetchJsonRows(
  client: pg.Client,
  schema: string,
  table: string,
  query: RowsQuery,
): Promise<string[]> {
  const { rows } = await client.query<{ json: string }>(jsonRowsSql(schema, table, query));
  return rows.map((r) => r.json);
}

export function jsonRowsSql(schema: string, table: string, query: RowsQuery): string {
  return `select row_to_json("_page_row")::text as json from (${selectSql(schema, table, query, quoteName)}) "_page_row"`;
}

export async function fetchRows(
  client: pg.Client,
  schema: string,
  table: string,
  query: RowsQuery,
): Promise<Array<Record<string, string | null>>> {
  const { rows } = await client.query<Record<string, string | null>>(rowsSql(schema, table, query));
  return rows;
}

/** Numbers line up on the right. */
export const isNumericType = (type: string): boolean =>
  /^(smallint|integer|bigint|real|double precision|numeric|money|oid)(\(.*\))?$/.test(type);

export const numericColumns = (columns: ColumnInfo[]): Set<string> =>
  new Set(columns.filter((col) => isNumericType(col.type)).map((col) => col.name));

/** By primary key, which keeps the pages stable. */
export const primaryKeyOrder = (columns: ColumnInfo[]): RowsQuery['orderBy'] =>
  columns
    .filter((col) => col.primaryKey !== null)
    .sort((a, b) => a.primaryKey! - b.primaryKey!)
    .map((col) => ({ column: col.name, descending: false }));

/** The exact number of rows, or null when counting takes more than a few seconds. */
export async function countRows(
  client: pg.Client,
  schema: string,
  table: string,
  filter?: string,
): Promise<number | null> {
  const where = filter?.trim() ? ` where ${filter.trim()}` : '';
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL statement_timeout = '5s'");
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from ${qualifiedName(schema, table)}${where}`,
    );
    return Number(rows[0]!.n);
  } catch (err) {
    if (/statement timeout|canceling statement/i.test((err as Error).message)) return null;
    throw err;
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
  }
}
