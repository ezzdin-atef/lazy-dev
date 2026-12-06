// Read the source schema from the PostgreSQL system catalogs.
// search_path is set to '' so every name returned by pg_get_*def()/format_type()
// is schema-qualified (same trick pg_dump uses).

import { log, qn } from '../../../shared/util.js';

// Excludes objects that belong to an extension (they are recreated by CREATE EXTENSION).
export const notExt = (catalog, oidExpr) =>
  `not exists (select 1 from pg_depend dx where dx.classid = '${catalog}'::regclass and dx.objid = ${oidExpr} and dx.deptype = 'e')`;

// Depth-first topological sort; cycles (not possible for views) are broken silently.
function sortByDeps(items, deps) {
  const byOid = new Map(items.map((v) => [v.oid, v]));
  const needs = new Map(items.map((v) => [v.oid, []]));
  for (const d of deps) if (byOid.has(d.dep_oid)) needs.get(d.view_oid)?.push(d.dep_oid);
  const out = [];
  const state = new Map(); // oid -> 'visiting' | 'done'
  const visit = (v) => {
    if (state.has(v.oid)) return;
    state.set(v.oid, 'visiting');
    for (const oid of needs.get(v.oid)) visit(byOid.get(oid));
    state.set(v.oid, 'done');
    out.push(v);
  };
  items.forEach(visit);
  return out;
}

export async function introspect(db, { include = [], exclude = [] } = {}) {
  const versionNum = Number((await db.query('show server_version_num')).rows[0].server_version_num);
  if (versionNum < 110000) throw new Error('Source server must be PostgreSQL 11 or newer');
  await db.query("set search_path = ''");

  const allSchemas = (
    await db.query(`
      select n.nspname from pg_namespace n
      where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        and n.nspname !~ '^pg_(toast_)?temp_'
        and ${notExt('pg_namespace', 'n.oid')}
      order by 1`)
  ).rows.map((r) => r.nspname);
  for (const s of include) if (!allSchemas.includes(s)) log.warn(`Schema "${s}" not found in source`);
  const schemas = allSchemas.filter((s) => (!include.length || include.includes(s)) && !exclude.includes(s));
  if (!schemas.length) throw new Error('No schemas to migrate');

  const q = async (sql, params = [schemas]) => (await db.query(sql, params)).rows;

  const extensions = await q(
    `select e.extname as name, n.nspname as schema
     from pg_extension e join pg_namespace n on n.oid = e.extnamespace
     where e.extname <> 'plpgsql' order by 1`,
    [],
  );

  const enums = await q(`
    select n.nspname as schema, t.typname as name,
      array_agg(e.enumlabel::text order by e.enumsortorder) as labels
    from pg_type t
      join pg_namespace n on n.oid = t.typnamespace
      join pg_enum e on e.enumtypid = t.oid
    where n.nspname = any($1) and ${notExt('pg_type', 't.oid')}
    group by n.nspname, t.typname order by 1, 2`);

  const domains = await q(`
    select n.nspname as schema, t.typname as name, format_type(t.typbasetype, t.typtypmod) as base,
      t.typnotnull as notnull, t.typdefault as "default",
      coalesce((select array_agg('CONSTRAINT ' || quote_ident(c.conname) || ' ' || pg_get_constraintdef(c.oid) order by c.conname)
                from pg_constraint c where c.contypid = t.oid and c.contype = 'c'), '{}') as checks
    from pg_type t join pg_namespace n on n.oid = t.typnamespace
    where t.typtype = 'd' and n.nspname = any($1) and ${notExt('pg_type', 't.oid')}
    order by 1, 2`);

  const composites = await q(`
    select n.nspname as schema, t.typname as name,
      array_agg(quote_ident(a.attname) || ' ' || format_type(a.atttypid, a.atttypmod) order by a.attnum) as attrs
    from pg_type t
      join pg_namespace n on n.oid = t.typnamespace
      join pg_class c on c.oid = t.typrelid and c.relkind = 'c'
      join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where t.typtype = 'c' and n.nspname = any($1) and ${notExt('pg_type', 't.oid')}
    group by n.nspname, t.typname order by 1, 2`);

  const functions = await q(`
    select n.nspname as schema, p.proname as name, pg_get_function_identity_arguments(p.oid) as args,
      pg_get_functiondef(p.oid) as def
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = any($1) and p.prokind in ('f', 'p') and ${notExt('pg_proc', 'p.oid')}
    order by 1, 2`);

  const sequences = await q(`
    select n.nspname as schema, c.relname as name, format_type(s.seqtypid, null) as type,
      s.seqstart::text as start, s.seqincrement::text as increment, s.seqmin::text as min,
      s.seqmax::text as max, s.seqcache::text as cache, s.seqcycle as cycle,
      d.deptype as dep, tn.nspname as tbl_schema, tc.relname as tbl_name, a.attname as col_name
    from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_sequence s on s.seqrelid = c.oid
      left join pg_depend d on d.classid = 'pg_class'::regclass and d.objid = c.oid
        and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i')
      left join pg_class tc on tc.oid = d.refobjid
      left join pg_namespace tn on tn.oid = tc.relnamespace
      left join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
    where c.relkind = 'S' and n.nspname = any($1) and ${notExt('pg_class', 'c.oid')}
    order by 1, 2`);
  for (const s of sequences) {
    const r = await db.query(`select last_value::text as last_value, is_called from ${qn(s.schema, s.name)}`);
    Object.assign(s, r.rows[0]);
  }

  const tables = await q(`
    select c.oid, n.nspname as schema, c.relname as name, c.relkind as kind, c.relpersistence as persistence,
      c.relispartition as is_partition, c.relrowsecurity as rls, c.relforcerowsecurity as force_rls,
      greatest(c.reltuples, 0)::float8 as est_rows,
      case when c.relkind = 'p' then pg_get_partkeydef(c.oid) end as partkey,
      case when c.relispartition then pg_get_expr(c.relpartbound, c.oid) end as partbound,
      (select quote_ident(pn.nspname) || '.' || quote_ident(pc.relname)
         from pg_inherits i join pg_class pc on pc.oid = i.inhparent join pg_namespace pn on pn.oid = pc.relnamespace
        where i.inhrelid = c.oid limit 1) as parent,
      c.reloptions::text[] as reloptions
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p') and n.nspname = any($1) and ${notExt('pg_class', 'c.oid')}
    order by 2, 3`);
  const oids = tables.map((t) => t.oid);

  const columns = await q(
    `
    select a.attrelid as table_oid, a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
      a.attnotnull as notnull, a.attidentity as identity,
      ${versionNum >= 120000 ? 'a.attgenerated' : "''::text"} as generated,
      pg_get_expr(d.adbin, d.adrelid) as "default",
      case when a.attcollation <> 0 and a.attcollation <> t.typcollation then
        (select quote_ident(cn.nspname) || '.' || quote_ident(co.collname)
           from pg_collation co join pg_namespace cn on cn.oid = co.collnamespace where co.oid = a.attcollation)
      end as collation
    from pg_attribute a
      join pg_type t on t.oid = a.atttypid
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where a.attrelid = any($1::oid[]) and a.attnum > 0 and not a.attisdropped
    order by a.attrelid, a.attnum`,
    [oids],
  );
  const byTable = new Map(tables.map((t) => [t.oid, (t.columns = [])]));
  for (const c of columns) byTable.get(c.table_oid).push(c);

  const constraints = await q(
    `
    select n.nspname as schema, c.relname as table, co.conname as name, co.contype as type,
      pg_get_constraintdef(co.oid) as def
    from pg_constraint co
      join pg_class c on c.oid = co.conrelid
      join pg_namespace n on n.oid = c.relnamespace
    where co.conrelid = any($1::oid[]) and co.contype in ('p', 'u', 'c', 'x', 'f')
      and co.conislocal and co.conparentid = 0
    order by 1, 2, 3`,
    [oids],
  );

  const indexes = await q(`
    select n.nspname as schema, ic.relname as name, c.relkind as table_kind, pg_get_indexdef(i.indexrelid) as def
    from pg_index i
      join pg_class ic on ic.oid = i.indexrelid
      join pg_class c on c.oid = i.indrelid
      join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = any($1) and c.relkind in ('r', 'p', 'm') and ${notExt('pg_class', 'c.oid')}
      and not exists (select 1 from pg_constraint co where co.conindid = i.indexrelid and co.contype in ('p', 'u', 'x'))
      and not exists (select 1 from pg_inherits ih where ih.inhrelid = i.indexrelid)
    order by 1, 2`);

  const unsortedViews = await q(`
    select c.oid, n.nspname as schema, c.relname as name, c.relkind as kind,
      pg_get_viewdef(c.oid) as def, c.reloptions::text[] as reloptions
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('v', 'm') and n.nspname = any($1) and ${notExt('pg_class', 'c.oid')}
    order by 2, 3`);
  // Views that read other views must come after them (matters for the backup file,
  // which is replayed in order without retries).
  const viewDeps = unsortedViews.length
    ? await q(
        `select distinct r.ev_class as view_oid, d.refobjid as dep_oid
         from pg_rewrite r join pg_depend d on d.classid = 'pg_rewrite'::regclass and d.objid = r.oid
         where r.ev_class = any($1::oid[]) and d.refclassid = 'pg_class'::regclass and d.refobjid <> r.ev_class`,
        [unsortedViews.map((v) => v.oid)],
      )
    : [];
  const views = sortByDeps(unsortedViews, viewDeps);

  const triggers = await q(
    `
    select n.nspname as schema, c.relname as table, t.tgname as name, t.tgenabled::text as enabled,
      pg_get_triggerdef(t.oid) as def
    from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
    where t.tgrelid = any($1::oid[]) and not t.tgisinternal
      ${versionNum >= 130000 ? 'and t.tgparentid = 0' : ''}
    order by 1, 2, 3`,
    [[...oids, ...views.map((v) => v.oid)]],
  );

  const policies = await q(`
    select schemaname as schema, tablename as table, policyname as name, permissive,
      roles::text[] as roles, cmd, qual, with_check
    from pg_policies where schemaname = any($1) order by 1, 2, 3`);

  // Things this tool does not recreate; reported so nothing is lost silently.
  const unsupported = (
    await q(`
      select 'aggregate' as kind, n.nspname || '.' || p.proname as name
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where p.prokind = 'a' and n.nspname = any($1) and ${notExt('pg_proc', 'p.oid')}
      union all
      select 'range type', n.nspname || '.' || t.typname
        from pg_type t join pg_namespace n on n.oid = t.typnamespace
        where t.typtype = 'r' and n.nspname = any($1) and ${notExt('pg_type', 't.oid')}
      union all
      select 'foreign table', n.nspname || '.' || c.relname
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind = 'f' and n.nspname = any($1) and ${notExt('pg_class', 'c.oid')}
      union all
      select 'large objects', count(*)::text from pg_largeobject_metadata having count(*) > 0`)
  ).concat(
    tables
      .filter((t) => t.parent && !t.is_partition)
      .map((t) => ({ kind: 'table inheritance (copied as a plain table)', name: `${t.schema}.${t.name}` })),
  );

  return {
    versionNum, schemas, extensions, enums, domains, composites, functions, sequences,
    tables, constraints, indexes, views, triggers, policies, unsupported,
  };
}
