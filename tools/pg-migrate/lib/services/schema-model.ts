// The source schema as read from the system catalogs. Field names are the column names of the queries in
// read-schema.ts. "def" fields hold SQL that PostgreSQL itself generated.

export interface Extension {
  name: string;
  schema: string;
}

export interface Column {
  name: string;
  type: string;
  notnull: boolean;
  /** "a" = always, "d" = by default, "" = not an identity column. */
  identity: string;
  /** "s" = stored, "v" = virtual, "" = a normal column. */
  generated: string;
  default: string | null;
  collation: string | null;
}

export interface Table {
  oid: number;
  schema: string;
  name: string;
  /** "r" = table, "p" = partitioned table. */
  kind: string;
  /** "u" = unlogged. */
  persistence: string;
  is_partition: boolean;
  rls: boolean;
  force_rls: boolean;
  est_rows: number;
  partkey: string | null;
  partbound: string | null;
  parent: string | null;
  reloptions: string[] | null;
  columns: Column[];
}

export interface View {
  oid: number;
  schema: string;
  name: string;
  /** "v" = view, "m" = materialized view. */
  kind: string;
  def: string;
  reloptions: string[] | null;
}

export interface SourceSchema {
  schemas: string[];
  extensions: Extension[];
  enums: Array<{ schema: string; name: string; labels: string[] }>;
  composites: Array<{ schema: string; name: string; attrs: string[] }>;
  domains: Array<{
    schema: string;
    name: string;
    base: string;
    notnull: boolean;
    default: string | null;
    checks: string[];
  }>;
  functions: Array<{ schema: string; name: string; args: string; def: string }>;
  sequences: Array<{
    schema: string;
    name: string;
    type: string;
    start: string;
    increment: string;
    min: string;
    max: string;
    cache: string;
    cycle: boolean;
    /** "i" = belongs to an identity column, "a" = owned by a column (serial), null = on its own. */
    dep: string | null;
    tbl_schema: string | null;
    tbl_name: string | null;
    col_name: string | null;
    last_value: string | null;
    is_called: boolean;
  }>;
  tables: Table[];
  /** type: "p" primary key, "u" unique, "c" check, "x" exclusion, "f" foreign key. */
  constraints: Array<{ schema: string; table: string; name: string; type: string; def: string }>;
  /** table_kind: "m" = on a materialized view, "p" = on a partitioned table. */
  indexes: Array<{ schema: string; name: string; table_kind: string; def: string }>;
  /** In the order they can be created. */
  views: View[];
  /** enabled: "D" = disabled. */
  triggers: Array<{ schema: string; table: string; name: string; enabled: string; def: string }>;
  policies: Array<{
    schema: string;
    table: string;
    name: string;
    permissive: string;
    roles: string[];
    cmd: string;
    qual: string | null;
    with_check: string | null;
  }>;
  /** Found on the source, but not recreated by this tool. */
  unsupported: Array<{ kind: string; name: string }>;
}
