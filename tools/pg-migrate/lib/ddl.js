// Turn the introspected model into ordered lists of SQL statements.
// Each statement is { name, sql } so failures can be reported precisely.

import { qi, ql, qn } from '../../../shared/util.js';

const key = (...parts) => parts.join('\u0000');
const stripSemicolon = (s) => s.trim().replace(/;+\s*$/, '');
const withOptions = (opts) => (opts?.length ? ` WITH (${opts.join(', ')})` : '');

function seqOptions(s) {
  return (
    `START WITH ${s.start} INCREMENT BY ${s.increment} MINVALUE ${s.min} MAXVALUE ${s.max} ` +
    `CACHE ${s.cache} ${s.cycle ? 'CYCLE' : 'NO CYCLE'}`
  );
}

function columnSql(table, col, identities) {
  let sql = `${qi(col.name)} ${col.type}`;
  if (col.collation) sql += ` COLLATE ${col.collation}`;
  if (col.generated === 's' || col.generated === 'v') {
    sql += ` GENERATED ALWAYS AS (${col.default}) ${col.generated === 's' ? 'STORED' : 'VIRTUAL'}`;
  } else if (col.identity) {
    const seq = identities.get(key(table.schema, table.name, col.name));
    const how = col.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT';
    // Keep the same sequence name so its value can be restored afterwards.
    const opts = seq ? ` (SEQUENCE NAME ${qn(seq.schema, seq.name)} ${seqOptions(seq)})` : '';
    sql += ` GENERATED ${how} AS IDENTITY${opts}`;
  } else if (col.default != null) {
    sql += ` DEFAULT ${col.default}`;
  }
  if (col.notnull) sql += ' NOT NULL';
  return sql;
}

function tableSql(t, identities) {
  const name = qn(t.schema, t.name);
  const unlogged = t.persistence === 'u' ? 'UNLOGGED ' : '';
  const partBy = t.partkey ? ` PARTITION BY ${t.partkey}` : '';
  if (t.is_partition) return `CREATE ${unlogged}TABLE ${name} PARTITION OF ${t.parent} ${t.partbound}${partBy}`;
  const cols = t.columns.map((c) => columnSql(t, c, identities));
  return `CREATE ${unlogged}TABLE ${name} (\n  ${cols.join(',\n  ')}\n)${partBy}${t.partkey ? '' : withOptions(t.reloptions)}`;
}

export function buildPlan(m) {
  const identities = new Map(
    m.sequences.filter((s) => s.dep === 'i').map((s) => [key(s.tbl_schema, s.tbl_name, s.col_name), s]),
  );

  const schemas = m.schemas.map((s) => ({ name: `schema ${s}`, sql: `CREATE SCHEMA IF NOT EXISTS ${qi(s)}` }));

  const extensions = m.extensions.map((e) => ({
    name: `extension ${e.name}`,
    ext: e.name,
    sql: `CREATE SCHEMA IF NOT EXISTS ${qi(e.schema)}; CREATE EXTENSION IF NOT EXISTS ${qi(e.name)} WITH SCHEMA ${qi(e.schema)}`,
  }));

  const types = [
    ...m.enums.map((e) => ({
      name: `enum ${e.schema}.${e.name}`,
      sql: `CREATE TYPE ${qn(e.schema, e.name)} AS ENUM (${e.labels.map(ql).join(', ')})`,
    })),
    ...m.composites.map((c) => ({
      name: `type ${c.schema}.${c.name}`,
      sql: `CREATE TYPE ${qn(c.schema, c.name)} AS (${c.attrs.join(', ')})`,
    })),
    ...m.domains.map((d) => ({
      name: `domain ${d.schema}.${d.name}`,
      sql:
        `CREATE DOMAIN ${qn(d.schema, d.name)} AS ${d.base}` +
        (d.default != null ? ` DEFAULT ${d.default}` : '') +
        (d.notnull ? ' NOT NULL' : '') +
        d.checks.map((c) => ` ${c}`).join(''),
    })),
    ...m.functions.map((f) => ({ name: `function ${f.schema}.${f.name}(${f.args})`, sql: f.def })),
  ];

  const sequences = m.sequences
    .filter((s) => s.dep !== 'i') // identity sequences are created with their column
    .map((s) => ({
      name: `sequence ${s.schema}.${s.name}`,
      sql: `CREATE SEQUENCE ${qn(s.schema, s.name)} AS ${s.type} ${seqOptions(s)}`,
    }));

  const tables = m.tables.map((t) => ({ name: `table ${t.schema}.${t.name}`, sql: tableSql(t, identities) }));

  const ownedBy = m.sequences
    .filter((s) => s.dep === 'a' && s.col_name)
    .map((s) => ({
      name: `sequence ${s.schema}.${s.name} owned by ${s.tbl_name}.${s.col_name}`,
      sql: `ALTER SEQUENCE ${qn(s.schema, s.name)} OWNED BY ${qn(s.tbl_schema, s.tbl_name)}.${qi(s.col_name)}`,
    }));

  const constraintStmt = (c) => ({
    name: `constraint ${c.schema}.${c.table}.${c.name}`,
    sql: `ALTER TABLE ${qn(c.schema, c.table)} ADD CONSTRAINT ${qi(c.name)} ${c.def}`,
  });
  const constraints = m.constraints.filter((c) => c.type !== 'f').map(constraintStmt);
  const foreignKeys = m.constraints.filter((c) => c.type === 'f').map(constraintStmt);

  const indexStmt = (i) => ({
    name: `index ${i.schema}.${i.name}`,
    // "ON ONLY" (partitioned parents) would skip the partitions; we want it to cascade.
    sql: i.table_kind === 'p' ? i.def.replace(' ON ONLY ', ' ON ') : i.def,
  });
  const indexes = m.indexes.filter((i) => i.table_kind !== 'm').map(indexStmt);
  const viewIndexes = m.indexes.filter((i) => i.table_kind === 'm').map(indexStmt);

  const views = m.views.map((v) => ({
    name: `${v.kind === 'm' ? 'materialized view' : 'view'} ${v.schema}.${v.name}`,
    sql:
      v.kind === 'm'
        ? `CREATE MATERIALIZED VIEW ${qn(v.schema, v.name)}${withOptions(v.reloptions)} AS\n${stripSemicolon(v.def)}\nWITH NO DATA`
        : `CREATE VIEW ${qn(v.schema, v.name)}${withOptions(v.reloptions)} AS\n${stripSemicolon(v.def)}`,
  }));
  const refresh = m.views
    .filter((v) => v.kind === 'm')
    .map((v) => ({ name: `refresh ${v.schema}.${v.name}`, sql: `REFRESH MATERIALIZED VIEW ${qn(v.schema, v.name)}` }));

  const triggers = m.triggers.map((t) => ({
    name: `trigger ${t.schema}.${t.table}.${t.name}`,
    sql:
      t.def +
      (t.enabled === 'D' ? `;\nALTER TABLE ${qn(t.schema, t.table)} DISABLE TRIGGER ${qi(t.name)}` : ''),
  }));

  const security = [
    ...m.tables
      .filter((t) => t.rls || t.force_rls)
      .map((t) => ({
        name: `row level security ${t.schema}.${t.name}`,
        sql:
          `ALTER TABLE ${qn(t.schema, t.name)} ENABLE ROW LEVEL SECURITY` +
          (t.force_rls ? `;\nALTER TABLE ${qn(t.schema, t.name)} FORCE ROW LEVEL SECURITY` : ''),
      })),
    ...m.policies.map((p) => ({
      name: `policy ${p.schema}.${p.table}.${p.name}`,
      sql:
        `CREATE POLICY ${qi(p.name)} ON ${qn(p.schema, p.table)} AS ${p.permissive} FOR ${p.cmd}` +
        ` TO ${p.roles.map((r) => (r === 'public' ? 'PUBLIC' : qi(r))).join(', ')}` +
        (p.qual ? ` USING (${p.qual})` : '') +
        (p.with_check ? ` WITH CHECK (${p.with_check})` : ''),
    })),
  ];

  const setvals = m.sequences
    .filter((s) => s.last_value != null)
    .map((s) => ({
      name: `sequence value ${s.schema}.${s.name}`,
      sql: `SELECT pg_catalog.setval(${ql(qn(s.schema, s.name))}, ${s.last_value}, ${s.is_called})`,
    }));

  // Data is copied for every real (leaf) table; partitioned parents hold no rows themselves.
  const dataTables = m.tables
    .filter((t) => t.kind === 'r')
    .map((t) => ({
      schema: t.schema,
      name: t.name,
      estRows: t.est_rows,
      columns: t.columns.filter((c) => !c.generated).map((c) => c.name),
    }));

  return {
    schemas, extensions, types, sequences, tables, ownedBy, constraints, indexes, foreignKeys,
    views, viewIndexes, refresh, triggers, security, setvals, dataTables,
  };
}
