import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';

// Stands in for the "pg" package. It answers the catalog queries with a small but varied schema and records
// every statement, so the tests can check what would run on a real server.

type Row = Record<string, unknown>;

export interface FakeServer {
  /** "user@host/database: SQL", in the order it was sent. */
  log: string[];
  /** Data received with COPY ... FROM STDIN, by table. */
  received: Map<string, string>;
  roles: string[];
  databases: string[];
  /** Objects already in the target schemas. */
  existing: string[];
  /** SQL that fails, and how many times. */
  failures: Array<{ match: RegExp; times: number; message: string }>;
}

export const server: FakeServer = {
  log: [],
  received: new Map(),
  roles: ['postgres'],
  databases: ['postgres', 'shop'],
  existing: [],
  failures: [],
};

export function resetServer(changes: Partial<FakeServer> = {}): void {
  Object.assign(server, {
    log: [],
    received: new Map(),
    roles: ['postgres'],
    databases: ['postgres', 'shop'],
    existing: [],
    failures: [],
    ...changes,
  });
}

const table = (oid: number, name: string, more: Row = {}): Row => ({
  oid,
  schema: 'public',
  name,
  kind: 'r',
  persistence: 'p',
  is_partition: false,
  rls: false,
  force_rls: false,
  est_rows: oid,
  partkey: null,
  partbound: null,
  parent: null,
  reloptions: null,
  ...more,
});
const column = (oid: number, name: string, type: string, more: Row = {}): Row => ({
  table_oid: oid,
  name,
  type,
  notnull: false,
  identity: '',
  generated: '',
  default: null,
  collation: null,
  ...more,
});
const sequence = (name: string, more: Row = {}): Row => ({
  schema: 'public',
  name,
  type: 'bigint',
  start: '1',
  increment: '1',
  min: '1',
  max: '9223372036854775807',
  cache: '1',
  cycle: false,
  dep: null,
  tbl_schema: null,
  tbl_name: null,
  col_name: null,
  ...more,
});

const ROWS: Record<string, string> = {
  'public.users': "1\tO'Brien\n2\tZoë\n",
  'public.orders_2026': '10\t1\n',
  'audit.Log "x"': 'a\nb\nc\n',
};

/** The first pattern that matches answers the query. */
const ANSWERS: Array<[RegExp, (params: unknown[]) => Row[]]> = [
  [/show server_version_num/, () => [{ server_version_num: '160002' }]],
  [/pg_export_snapshot/, () => [{ id: "0001-'A" }]],
  [/select rolcanlogin/, ([name]) => (server.roles.includes(name as string) ? [{ rolcanlogin: false }] : [])],
  [/select rolname as name/, () => server.roles.map((name) => ({ name }))],
  [
    /from pg_database where datname/,
    ([name]) => (server.databases.includes(name as string) ? [{ enc: 'UTF8', owner: 'postgres' }] : []),
  ],
  [
    /datname as name/,
    () =>
      server.databases.map((name) => ({
        name,
        encoding: 'UTF8',
        owner: 'postgres',
        canConnect: true,
        bytes: '8000000',
        size: '8 MB',
      })),
  ],
  [/select 1 from pg_namespace/, () => [{ one: 1 }]],
  [/limit 10/, () => server.existing.map((name) => ({ name }))],
  [/select nspname from pg_namespace/, () => [{ nspname: 'public' }, { nspname: 'audit' }]],
  [/select n\.nspname from pg_namespace/, () => [{ nspname: 'audit' }, { nspname: 'public' }]],
  [/from pg_available_extensions/, () => [{ name: 'pgcrypto' }]],
  [
    /from pg_extension/,
    () => [
      { name: 'pgcrypto', schema: 'public' },
      { name: 'vector', schema: 'public' },
    ],
  ],
  [/join pg_enum/, () => [{ schema: 'public', name: 'status', labels: ['new', "can't"] }]],
  [
    /typtype = 'd'/,
    () => [
      {
        schema: 'public',
        name: 'email',
        base: 'text',
        notnull: true,
        default: "''::text",
        checks: ["CONSTRAINT has_at CHECK ((VALUE ~ '@'::text))"],
      },
    ],
  ],
  [/typtype = 'c'/, () => [{ schema: 'public', name: 'point2', attrs: ['x integer', 'y integer'] }]],
  [/pg_get_functiondef/, () => [{ schema: 'public', name: 'touch', args: '', def: 'CREATE FUNCTION public.touch()' }]],
  [
    /join pg_sequence/,
    () => [
      sequence('orders_id_seq', { dep: 'i', tbl_schema: 'public', tbl_name: 'orders', col_name: 'id' }),
      sequence('users_id_seq', {
        type: 'integer',
        cycle: true,
        dep: 'a',
        tbl_schema: 'public',
        tbl_name: 'users',
        col_name: 'id',
      }),
      sequence('lonely', { increment: '5' }),
    ],
  ],
  [/select last_value/, () => [{ last_value: '42', is_called: true }]],
  [
    /pg_get_partkeydef/,
    () => [
      table(1, 'Log "x"', { schema: 'audit', persistence: 'u', reloptions: ['fillfactor=70'] }),
      table(2, 'empty'),
      table(3, 'orders', { kind: 'p', partkey: 'RANGE (id)' }),
      table(4, 'orders_2026', {
        is_partition: true,
        parent: 'public.orders',
        partbound: 'FOR VALUES FROM (1) TO (9)',
      }),
      table(5, 'users', { rls: true, force_rls: true }),
      table(6, 'old_style', { parent: 'public.users' }),
    ],
  ],
  [
    /from pg_attribute a/,
    () => [
      column(1, 'line', 'text', { collation: 'pg_catalog."C"' }),
      column(3, 'id', 'bigint', { identity: 'a', notnull: true }),
      column(3, 'user_id', 'integer'),
      column(4, 'id', 'bigint', { identity: 'a', notnull: true }),
      column(4, 'user_id', 'integer'),
      column(5, 'id', 'integer', { notnull: true, default: "nextval('public.users_id_seq'::regclass)" }),
      column(5, 'name', 'text'),
      column(5, 'upper name', 'text', { generated: 's', default: 'upper(name)' }),
      column(6, 'id', 'integer', { identity: 'd' }),
    ],
  ],
  [
    /co\.conrelid = any/,
    () => [
      { schema: 'public', table: 'orders', name: 'orders_user', type: 'f', def: 'FOREIGN KEY (user_id) REFERENCES u' },
      { schema: 'public', table: 'users', name: 'users_pkey', type: 'p', def: 'PRIMARY KEY (id)' },
    ],
  ],
  [
    /pg_get_indexdef/,
    () => [
      { schema: 'public', name: 'o_idx', table_kind: 'p', def: 'CREATE INDEX o_idx ON ONLY public.orders (id)' },
      { schema: 'public', name: 'mv_idx', table_kind: 'm', def: 'CREATE INDEX mv_idx ON public.totals (n)' },
    ],
  ],
  [
    /pg_get_viewdef/,
    () => [
      { oid: 20, schema: 'public', name: 'a_names', kind: 'v', def: ' SELECT * FROM public.z;', reloptions: null },
      { oid: 21, schema: 'public', name: 'totals', kind: 'm', def: ' SELECT 1 AS n;', reloptions: null },
      { oid: 22, schema: 'public', name: 'z', kind: 'v', def: ' SELECT 1;', reloptions: ['security_barrier=true'] },
    ],
  ],
  [/from pg_rewrite/, () => [{ view_oid: 20, dep_oid: 22 }]],
  [
    /pg_get_triggerdef/,
    () => [{ schema: 'public', table: 'users', name: 'touch_it', enabled: 'D', def: 'CREATE TRIGGER touch_it' }],
  ],
  [
    /from pg_policies/,
    () => [
      {
        schema: 'public',
        table: 'users',
        name: 'own rows',
        permissive: 'PERMISSIVE',
        roles: ['public', 'App'],
        cmd: 'ALL',
        qual: 'true',
        with_check: 'false',
      },
    ],
  ],
  [/'aggregate' as kind/, () => [{ kind: 'aggregate', name: 'public.median' }]],
  [/^select count/, () => [{ n: '3' }]],
];

const tableOf = (sql: string): string =>
  /COPY "(\w+)"\."((?:[^"]|"")+)"/.exec(sql)!.slice(1).join('.').replace(/""/g, '"');

class FakeClient extends EventEmitter {
  private readonly name: string;

  constructor(config: { user: string; host: string; database?: string }) {
    super();
    this.name = `${config.user}@${config.host}/${config.database ?? ''}`;
  }

  async connect(): Promise<void> {}
  async end(): Promise<void> {}

  query(statement: string | { text: string }, params: unknown[] = []): unknown {
    const sql = typeof statement === 'string' ? statement : statement.text;
    server.log.push(`${this.name}: ${sql.replace(/\s+/g, ' ').trim()}`);
    if (typeof statement !== 'string') return sql.includes('TO STDOUT') ? sendRows(sql) : receiveRows(sql);

    const failure = server.failures.find((f) => f.times > 0 && f.match.test(sql));
    if (failure) {
      failure.times--;
      return Promise.reject(new Error(failure.message));
    }
    const rows = ANSWERS.find(([match]) => match.test(sql))?.[1](params) ?? [];
    return Promise.resolve({ rows, rowCount: rows.length });
  }
}

const countRows = (text: string): number => text.split('\n').length - 1;

function sendRows(sql: string): Readable {
  const text = ROWS[tableOf(sql)] ?? '';
  return Object.assign(Readable.from(text ? [Buffer.from(text)] : []), { rowCount: countRows(text) });
}

function receiveRows(sql: string): Writable {
  let text = '';
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      text += chunk.toString();
      done();
    },
    final(done) {
      server.received.set(tableOf(sql), text);
      Object.assign(stream, { rowCount: countRows(text) });
      done();
    },
  });
  return stream;
}

export default { Client: FakeClient };
