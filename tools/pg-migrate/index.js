#!/usr/bin/env node
// Back up a PostgreSQL database and clone it (schema + data) from any provider to any other.
// Run `pg-migrate --help` (or `npm run pg-migrate -- --help`) for usage.

import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { backupSource, newBackupDir } from './lib/backup.js';
import { connect, describe, parseDbUrl } from './lib/connection.js';
import { copyData } from './lib/copy.js';
import { buildPlan } from './lib/ddl.js';
import { introspect, notExt } from './lib/introspect.js';
import { canPrompt, closePrompts, confirm } from '../../shared/prompt.js';
import { provisionTarget } from './lib/provision.js';
import { banner, c, fmtDuration, fmtNum, log, plural, qi, section, table } from '../../shared/util.js';
import { askProject, askUrl, runWizard } from './lib/wizard.js';

const HELP = `
${c.bold('pg-migrate')} - back up a PostgreSQL database and clone it to another server.

${c.bold('Usage')}
  pg-migrate                            Interactive: asks for everything
  pg-migrate --project my-app --source <url> --target <url>

  --project   PROJECT_NAME         Names the backup folder: backups/<project>-<hash>
  --source    SOURCE_DATABASE_URL  Database to copy from (e.g. Neon)
  --target    TARGET_DATABASE_URL  Target server login that can create users and
                                   databases (e.g. the postgres user on Coolify)

Anything not given is asked for (also with -y, when running in a terminal).
Values from flags/.env are offered as defaults: press Enter to accept them.

${c.bold('Without prompts (-y)')} give the user/database with flags or env (created if
missing; default: the user and database from the target URL):
  --user      TARGET_DB_USER       Owner of the migrated database
  --password  TARGET_DB_PASSWORD   Its password
  --database  TARGET_DB_NAME       Database to copy into

${c.bold('Backup')}
  --backup-dir <dir>    Parent folder for backups (default: backups)
  --skip-backup         Do not download a backup of the source

${c.bold('Options')}
  --clean               Drop and recreate the migrated schemas on the target if not empty
  --schema <name>       Only migrate this schema (repeatable). Default: all user schemas
  --exclude-schema <n>  Skip this schema (repeatable)
  --schema-only         Create the structure but copy no data (the backup still has data)
  --jobs <n>            Tables copied in parallel (default 4)
  --locale <name>       LC_COLLATE/LC_CTYPE for a new database, e.g. C.UTF-8
  --reset-password      (-y mode) If the user exists, set its password to --password
  --skip-verify         Skip the row-count comparison at the end
  -y, --yes             No questions beyond missing values
  -h, --help            Show this help
`;

const OPTIONS = {
  project: { type: 'string' },
  source: { type: 'string' },
  target: { type: 'string' },
  user: { type: 'string' },
  password: { type: 'string' },
  database: { type: 'string' },
  'backup-dir': { type: 'string' },
  'skip-backup': { type: 'boolean' },
  clean: { type: 'boolean' },
  schema: { type: 'string', multiple: true },
  'exclude-schema': { type: 'string', multiple: true },
  'schema-only': { type: 'boolean' },
  jobs: { type: 'string' },
  locale: { type: 'string' },
  'reset-password': { type: 'boolean' },
  'skip-verify': { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  help: { type: 'boolean', short: 'h' },
};

class UsageError extends Error {}

// -y mode: use the flag/env value, or ask for it when a terminal is attached.
async function urlOrAsk(label, raw, flag, envName) {
  if (raw) {
    const cfg = parseDbUrl(raw, label);
    const client = await connect(cfg, cfg.database || 'postgres');
    await client.end();
    log.ok(`${label}: connected to ${describe(cfg, cfg.database || 'postgres')}`);
    return cfg;
  }
  if (canPrompt()) return askUrl(label, undefined);
  throw new UsageError(`${label} URL is missing: pass ${flag} or set ${envName}`);
}

async function main() {
  try {
    process.loadEnvFile();
  } catch {
    /* no .env file */
  }

  let o;
  try {
    ({ values: o } = parseArgs({ options: OPTIONS }));
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (o.help) {
    console.log(HELP);
    return 0;
  }

  const env = process.env;
  const interactive = !o.yes;
  const backup = !o['skip-backup'];
  const jobs = Math.max(1, Number.parseInt(o.jobs ?? '4', 10) || 4);
  const schemaOnly = !!o['schema-only'];
  const defaults = {
    project: o.project ?? env.PROJECT_NAME,
    sourceRaw: o.source ?? env.SOURCE_DATABASE_URL,
    targetRaw: o.target ?? env.TARGET_DATABASE_URL,
    user: o.user ?? env.TARGET_DB_USER,
    password: o.password ?? env.TARGET_DB_PASSWORD,
    database: o.database ?? env.TARGET_DB_NAME,
  };

  banner(backup ? 'backup + migrate PostgreSQL' : 'migrate PostgreSQL');

  let project, source, admin, target, resetPassword;
  let actions = [];
  if (interactive) {
    ({ project, source, admin, target, resetPassword, actions } = await runWizard(defaults, { backup }));
  } else {
    if (backup) {
      project = defaults.project ?? (canPrompt() ? await askProject() : undefined);
    }
    source = await urlOrAsk('Source', defaults.sourceRaw, '--source', 'SOURCE_DATABASE_URL');
    admin = await urlOrAsk('Target', defaults.targetRaw, '--target', 'TARGET_DATABASE_URL');
    if (backup && !project) {
      project = source.database;
      log.warn(`No project name given (--project / PROJECT_NAME); using "${project}"`);
    }
    target = {
      ...admin,
      label: 'Target',
      user: defaults.user ?? admin.user,
      password: defaults.password ?? (defaults.user && defaults.user !== admin.user ? undefined : admin.password),
      database: defaults.database ?? admin.database,
    };
    resetPassword = !!o['reset-password'];
    actions = [`user "${target.user}" and database "${target.database}" (created if missing)`];
  }

  if (!source.database) throw new UsageError('Source URL must include a database name');
  if (source.host === target.host && source.port === target.port && source.database === target.database) {
    throw new UsageError('Source and target point to the same database');
  }

  const backupDir = backup ? newBackupDir(project, o['backup-dir']) : null;

  section('Summary');
  table([
    ...(backup ? [['Project', c.bold(project)], ['Backup', `${backupDir}${c.dim('  (source dump, made first)')}`]] : []),
    ['Source', describe(source)],
    ['Target', describe(target)],
    ...actions.map((a) => ['', c.dim(`- ${a}`)]),
    ['Mode', `${schemaOnly ? 'schema only' : 'schema + data'}${o.clean ? c.yellow(', CLEAN target first') : ''}`],
    ...(o.schema?.length ? [['Schemas', o.schema.join(', ')]] : []),
    ...(o['exclude-schema']?.length ? [['Excluded', o['exclude-schema'].join(', ')]] : []),
  ]);
  if (!backup) log.warn('No backup of the source will be made (--skip-backup)');
  if (/-pooler\./.test(source.host)) {
    log.warn('Source uses a connection pooler host. Use the direct host (without "-pooler") for a consistent snapshot.');
  }
  console.log('');
  if (interactive && !(await confirm(backup ? 'Download the backup and start the migration?' : 'Start the migration?', true))) {
    console.log(c.yellow('Aborted. Nothing was changed.'));
    return 1;
  }

  const started = Date.now();
  const failures = [];
  const clients = [];
  const open = async (cfg, db) => {
    const client = await connect(cfg, db);
    clients.push(client);
    return client;
  };
  let backupResult = null;

  async function run(client, title, stmts, { retry = false } = {}) {
    if (!stmts.length) return;
    log.step(`${title} ${c.dim(`(${stmts.length})`)}`);
    let pending = stmts;
    let failed;
    for (;;) {
      failed = [];
      for (const s of pending) {
        try {
          await client.query(s.sql);
        } catch (err) {
          failed.push({ ...s, error: err.message });
        }
      }
      // Retry objects that depend on each other until no more progress is made.
      if (!retry || !failed.length || failed.length === pending.length) break;
      pending = failed;
    }
    for (const f of failed) {
      log.warn(`${f.name}: ${f.error}`);
      failures.push({ phase: title, ...f });
    }
    const okCount = stmts.length - failed.length;
    (failed.length ? log.warn : log.ok)(`${okCount}/${stmts.length} done`);
  }

  try {
    // 1. Read the source inside one snapshot (shared by the backup, the copy and the verify)
    log.step('Reading source schema');
    const src = await open(source);
    await src.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    let snapshot = null;
    try {
      snapshot = (await src.query('select pg_export_snapshot() as id')).rows[0].id;
    } catch (err) {
      log.warn(`Cannot export a snapshot (${err.message}); tables are copied without a shared snapshot`);
      await src.query('ROLLBACK');
      await src.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    }
    const model = await introspect(src, { include: o.schema ?? [], exclude: o['exclude-schema'] ?? [] });
    const plan = buildPlan(model);
    log.info(`Schemas: ${model.schemas.join(', ')}`);
    log.info(
      [
        plural(model.tables.length, 'table'),
        plural(model.views.length, 'view'),
        plural(model.sequences.length, 'sequence'),
        plural(model.functions.length, 'function'),
        plural(model.enums.length + model.domains.length + model.composites.length, 'type'),
        plural(model.indexes.length, 'index', 'es'),
        plural(model.constraints.length, 'constraint'),
        plural(model.triggers.length, 'trigger'),
        plural(model.extensions.length, 'extension'),
      ].join(', '),
    );
    for (const u of model.unsupported) log.warn(`Not migrated: ${u.kind} ${u.name}`);

    // 2. Backup of the source, before anything on the target is touched
    if (backup) {
      log.step(`Downloading backup to ${backupDir}`);
      backupResult = await backupSource({ client: src, source, model, plan, dir: backupDir, project, snapshot });
    }

    // 3. Target user + database
    log.step('Preparing target user and database');
    await provisionTarget({ target, admin, resetPassword, locale: o.locale });

    // 4. Target sessions: one as the app user (owns everything), one as admin for extensions/cleanup
    const tgt = await open(target);
    const adminTgt = admin ? await open(admin, target.database) : null;
    for (const client of [tgt, adminTgt].filter(Boolean)) {
      await client.query("SET check_function_bodies = off; SET search_path = ''; SET client_min_messages = warning");
    }

    const existing = (
      await tgt.query(
        `select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where c.relkind in ('r','p','v','m','f') and n.nspname = any($1) and ${notExt('pg_class', 'c.oid')} limit 10`,
        [model.schemas],
      )
    ).rows.map((r) => r.name);
    if (existing.length) {
      const list = `${existing.join(', ')}${existing.length === 10 ? ', ...' : ''}`;
      let clean = !!o.clean;
      if (!clean && interactive) {
        log.warn(`Database "${target.database}" is not empty. It already contains: ${list}`);
        clean = await confirm(`Drop schemas ${model.schemas.join(', ')} in "${target.database}" and recreate them?`);
        if (!clean) throw new Error('Target is not empty; nothing was changed in it');
      }
      if (!clean) {
        throw new UsageError(`Target already contains objects (${list}).\nRe-run with --clean to drop and recreate the migrated schemas.`);
      }
      log.step('Cleaning target');
      const present = (await tgt.query('select nspname from pg_namespace where nspname = any($1)', [model.schemas])).rows;
      for (const { nspname } of present) {
        await (adminTgt ?? tgt).query(`DROP SCHEMA ${qi(nspname)} CASCADE`);
        log.ok(`Dropped schema ${nspname}`);
      }
    }

    // 5. Structure needed before the data
    await run(tgt, 'Creating schemas', plan.schemas);

    if (plan.extensions.length) {
      const extClient = adminTgt ?? tgt;
      const available = new Set((await extClient.query('select name from pg_available_extensions')).rows.map((r) => r.name));
      for (const e of plan.extensions.filter((e) => !available.has(e.ext))) {
        log.warn(`Extension "${e.ext}" is not installed on the target server; skipped`);
      }
      await run(extClient, 'Creating extensions', plan.extensions.filter((e) => available.has(e.ext)));
    }

    await run(tgt, 'Creating types and functions', plan.types, { retry: true });
    await run(tgt, 'Creating sequences', plan.sequences);
    await run(tgt, 'Creating tables', plan.tables, { retry: true });
    await run(tgt, 'Linking sequences to columns', plan.ownedBy);

    // 6. Data (before indexes/constraints: much faster, and no FK ordering issues)
    let copiedRows = 0;
    if (!schemaOnly && plan.dataTables.length) {
      log.step(`Copying data ${c.dim(`(${plural(plan.dataTables.length, 'table')}, ${jobs} in parallel)`)}`);
      const res = await copyData({ source, target, tables: plan.dataTables, jobs, snapshot });
      failures.push(...res.failures);
      copiedRows = res.rows;
      log.ok(`${fmtNum(copiedRows)} rows copied`);
    }

    // 7. Structure that is faster / only possible after the data
    await run(tgt, 'Adding primary keys, unique and check constraints', plan.constraints);
    await run(tgt, 'Creating indexes', plan.indexes);
    await run(tgt, 'Adding foreign keys', plan.foreignKeys);
    await run(tgt, 'Creating views', plan.views, { retry: true });
    await run(tgt, 'Creating materialized view indexes', plan.viewIndexes);
    if (!schemaOnly) await run(tgt, 'Refreshing materialized views', plan.refresh, { retry: true });
    await run(tgt, 'Creating triggers', plan.triggers);
    await run(tgt, 'Applying row level security', plan.security);
    if (!schemaOnly) await run(tgt, 'Restoring sequence values', plan.setvals);
    if (!schemaOnly) await run(tgt, 'Analyzing target', [{ name: 'analyze', sql: 'ANALYZE' }]);

    // 8. Verify row counts (source counted inside the same snapshot that was copied)
    let mismatches = 0;
    if (!schemaOnly && !o['skip-verify'] && plan.dataTables.length) {
      log.step('Verifying row counts');
      for (const t of plan.dataTables) {
        const sql = `select count(*)::text as n from only ${qi(t.schema)}.${qi(t.name)}`;
        const a = (await src.query(sql)).rows[0].n;
        const b = await tgt.query(sql).then((r) => r.rows[0].n, (e) => `error: ${e.message}`);
        if (a !== b) {
          mismatches++;
          log.warn(`${t.schema}.${t.name}: source ${a}, target ${b}`);
        }
      }
      if (!mismatches) log.ok(`All ${plural(plan.dataTables.length, 'table')} match`);
    }
    await src.query('COMMIT');

    // 9. Result
    const took = fmtDuration(Date.now() - started);
    const rows = [
      ['Target', describe(target)],
      ...(schemaOnly ? [] : [['Data', `${fmtNum(copiedRows)} rows in ${plural(plan.dataTables.length, 'table')}`]]),
      ...(backupResult ? [['Backup', backupResult.file]] : []),
      ['Time', took],
    ];
    if (!failures.length && !mismatches) {
      section('Done');
      table(rows);
      console.log(`\n${c.green(c.bold('Migration finished successfully.'))}\n`);
      return 0;
    }
    const file = `migration-errors-${new Date().toISOString().replace(/[:.]/g, '-')}.sql`;
    writeFileSync(
      file,
      failures
        .map((f) => `-- [${f.phase}] ${f.name}\n-- ERROR: ${f.error.replace(/\n/g, '\n-- ')}\n${f.sql ? `${f.sql};` : ''}\n`)
        .join('\n'),
    );
    section('Finished with problems');
    table([
      ...rows,
      ['Failed', c.yellow(plural(failures.length, 'statement'))],
      ...(mismatches ? [['Mismatch', c.yellow(plural(mismatches, 'table'))]] : []),
      ['Details', file],
    ]);
    console.log(`\n${c.yellow(c.bold('Migration finished with problems; see the details file above.'))}\n`);
    return 1;
  } catch (err) {
    if (backupResult) err.backupFile = backupResult.file;
    throw err;
  } finally {
    await Promise.all(clients.map((client) => client.end().catch(() => {})));
  }
}

main().then(
  (code) => {
    closePrompts();
    process.exit(code);
  },
  (err) => {
    closePrompts();
    console.log('');
    log.error(err.message);
    if (err instanceof UsageError) log.detail('Run "pg-migrate --help" for usage.');
    if (err.backupFile) log.detail(`The source backup is safe at ${err.backupFile}`);
    process.exit(1);
  },
);
