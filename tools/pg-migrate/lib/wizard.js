// Interactive setup: asks for the project name, the source and target URLs, then whether
// to create or reuse the target user and database. Every answer is checked right away.

import { connect, describe, parseDbUrl } from './connection.js';
import { ask, askHidden, choose, confirm } from '../../../shared/prompt.js';
import { c, log, section } from '../../../shared/util.js';

const HINTS = {
  Source: 'the database to copy FROM, e.g. your Neon connection string',
  Target: 'the server to copy INTO, as a user that can create users/databases (e.g. postgres)',
};

export function parseOrUndefined(raw) {
  try {
    return raw ? { raw, cfg: parseDbUrl(raw, 'x') } : undefined;
  } catch {
    return undefined;
  }
}

// Asks for a postgres URL and keeps asking until a connection works.
export async function askUrl(label, defRaw) {
  const def = parseOrUndefined(defRaw);
  section(label, HINTS[label]);
  for (;;) {
    const raw = await ask(`${label} URL`, { def: def?.raw, defLabel: def && describe(def.cfg) });
    try {
      const cfg = parseDbUrl(raw, label);
      const db = cfg.database || 'postgres';
      log.info(`Connecting to ${describe(cfg, db)} ...`);
      const client = await connect(cfg, db);
      await client.end();
      log.ok(`Connected to ${c.bold(describe(cfg, db))}`);
      return cfg;
    } catch (err) {
      log.error(err.message);
      if (/URL/.test(err.message)) log.detail('Format: postgresql://user:password@host:5432/database?sslmode=require');
    }
  }
}

export async function askProject(def) {
  section('Project', 'names the backup folder, e.g. backups/my-app-3f9a1c');
  return ask('Project name', {
    def,
    validate: (v) => (/[a-z0-9]/i.test(v) ? null : 'Use at least one letter or digit.'),
  });
}

async function askNewPassword(username) {
  for (;;) {
    const pw = await askHidden(`Password for new user "${username}"`);
    if ((await askHidden('Repeat the password')) === pw) return pw;
    log.error('Passwords do not match, try again');
  }
}

async function canLogin(server, user, password, database) {
  try {
    const client = await connect({ ...server, label: 'Target', user, password }, database);
    await client.end();
    log.ok(`Logged in as ${user}`);
    return true;
  } catch (err) {
    log.error(`Cannot log in as "${user}": ${err.message}`);
    return false;
  }
}

/**
 * @param defaults { project, sourceRaw, targetRaw, user, password, database } from flags/env
 * @param opts { backup } ask for the project name only when a backup will be made
 * @returns { project, source, admin, target, resetPassword, actions: string[] }
 */
export async function runWizard(defaults, { backup = true } = {}) {
  const project = backup ? await askProject(defaults.project) : undefined;

  const source = await askUrl('Source', defaults.sourceRaw);
  if (!source.database) throw new Error('Source URL must include a database name');

  const admin = await askUrl('Target', defaults.targetRaw);
  const server = { host: admin.host, port: admin.port, sslmode: admin.sslmode, options: admin.options };
  const a = await connect(admin, admin.database || 'postgres');
  const actions = [];
  let user;
  let password;
  let resetPassword = false;
  let userIsNew = false;
  let database;

  try {
    const roleExists = async (name) => (await a.query('select 1 from pg_roles where rolname = $1', [name])).rowCount > 0;
    const dbInfo = async (name) =>
      (await a.query('select pg_encoding_to_char(encoding) as enc from pg_database where datname = $1', [name])).rows[0];

    // ---- user ----
    section('Target user', 'owner of the migrated database');
    let mode = await choose('Which database user should own the data?', ['Create a new user', 'Use an existing user']);
    for (;;) {
      user = await ask('Username', { def: defaults.user });
      const exists = await roleExists(user);
      if (mode === 0 && exists) {
        const pick = await choose(`User "${user}" already exists. What now?`, [
          'Use it and set a new password',
          'Use it with its current password',
          'Enter a different username',
        ]);
        if (pick === 2) continue;
        mode = 1;
        resetPassword = pick === 0;
      } else if (mode === 1 && !exists) {
        const pick = await choose(`User "${user}" does not exist. What now?`, ['Create it', 'Enter a different username']);
        if (pick === 1) continue;
        mode = 0;
      }
      break;
    }
    if (mode === 0) {
      password = await askNewPassword(user);
      userIsNew = true;
      actions.push(`create user "${user}"`);
    } else if (resetPassword) {
      password = await askNewPassword(user);
      actions.push(`use existing user "${user}" and change its password`);
    } else {
      actions.push(`use existing user "${user}"`);
    }

    // ---- database ----
    section('Target database', 'where the data is copied to');
    mode = await choose('Which database should receive the data?', ['Create a new database (UTF8)', 'Use an existing database']);
    for (;;) {
      database = await ask('Database name', { def: defaults.database ?? user });
      const info = await dbInfo(database);
      if (mode === 0 && info) {
        const pick = await choose(`Database "${database}" already exists (${info.enc}). What now?`, [
          'Use it',
          'Enter a different name',
        ]);
        if (pick === 1) continue;
        mode = 1;
      } else if (mode === 1 && !info) {
        const pick = await choose(`Database "${database}" does not exist. What now?`, [
          'Create it (UTF8)',
          'Enter a different name',
        ]);
        if (pick === 1) continue;
        mode = 0;
      }
      if (info && info.enc !== 'UTF8') {
        log.warn(`Database "${database}" uses ${info.enc} encoding, not UTF8; non-ASCII data may fail to copy`);
        if (!(await confirm('Continue with this database anyway?'))) continue;
      }
      break;
    }
    actions.push(mode === 0 ? `create database "${database}" (UTF8, owner "${user}")` : `use existing database "${database}"`);

    // ---- existing user + current password: check it now rather than halfway through ----
    if (!userIsNew && !resetPassword) {
      const loginDb = mode === 1 ? database : admin.database || 'postgres';
      const known = user === admin.user ? admin.password : defaults.password;
      for (;;) {
        password = await askHidden(`Password of "${user}"`, { def: known, defLabel: 'use the one from the URL/.env' });
        if (await canLogin(server, user, password, loginDb)) break;
      }
    }
  } finally {
    await a.end();
  }

  const target = { ...server, label: 'Target', user, password, database };
  return { project, source, admin, target, resetPassword, actions };
}
