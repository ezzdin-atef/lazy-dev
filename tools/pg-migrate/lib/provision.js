// Make sure the target user (role) and UTF8 database exist.
// Everything is idempotent: existing users/databases are reused.

import { connect, describe } from './connection.js';
import { log, qi, ql } from '../../../shared/util.js';

export async function provisionTarget({ target, admin, resetPassword, locale }) {
  if (!target.user) throw new Error('Target URL must include a user name');
  if (!target.database) throw new Error('Target URL must include a database name');

  if (!admin) {
    log.info('No admin URL given: assuming the target user and database already exist');
    try {
      const c = await connect(target);
      await c.end();
    } catch (err) {
      throw new Error(
        `Cannot connect to ${describe(target)}: ${err.message}\n` +
          'Pass --target-admin (a superuser URL, e.g. the "postgres" user) so the user/database can be created.',
      );
    }
    log.ok(`Connected to target as ${target.user}`);
    return;
  }

  const a = await connect(admin, admin.database || 'postgres');
  let createdDb = false;
  try {
    // --- user ---
    const role = await a.query('select rolcanlogin from pg_roles where rolname = $1', [target.user]);
    if (role.rowCount === 0) {
      if (!target.password) throw new Error('Target URL has no password; one is required to create the user');
      await a.query(`CREATE ROLE ${qi(target.user)} WITH LOGIN PASSWORD ${ql(target.password)}`);
      log.ok(`Created user ${target.user}`);
    } else {
      log.info(`User ${target.user} already exists`);
      if (!role.rows[0].rolcanlogin) await a.query(`ALTER ROLE ${qi(target.user)} WITH LOGIN`);
      if (resetPassword && target.password) {
        await a.query(`ALTER ROLE ${qi(target.user)} WITH PASSWORD ${ql(target.password)}`);
        log.ok(`Updated password of ${target.user}`);
      }
    }

    // --- database ---
    const db = await a.query(
      'select pg_encoding_to_char(encoding) as enc, pg_get_userbyid(datdba) as owner from pg_database where datname = $1',
      [target.database],
    );
    if (db.rowCount === 0) {
      const loc = locale ? ` LC_COLLATE ${ql(locale)} LC_CTYPE ${ql(locale)}` : '';
      try {
        await a.query(
          `CREATE DATABASE ${qi(target.database)} WITH OWNER ${qi(target.user)} ENCODING 'UTF8' TEMPLATE template0${loc}`,
        );
      } catch (err) {
        if (/encoding|locale|collat/i.test(err.message)) {
          err.message += ' (hint: pass --locale with a UTF-8 locale available on the server, e.g. C.UTF-8 or en_US.UTF-8)';
        }
        throw err;
      }
      createdDb = true;
      log.ok(`Created database ${target.database} (UTF8, owner ${target.user})`);
    } else {
      const { enc, owner } = db.rows[0];
      log.info(`Database ${target.database} already exists (encoding ${enc}, owner ${owner})`);
      if (enc !== 'UTF8') log.warn(`Target database encoding is ${enc}, not UTF8; non-ASCII data may fail to copy`);
    }
    await a
      .query(`GRANT ALL PRIVILEGES ON DATABASE ${qi(target.database)} TO ${qi(target.user)}`)
      .catch((err) => log.warn(`Could not grant privileges on database ${target.database}: ${err.message}`));
  } finally {
    await a.end();
  }

  // --- public schema rights (PG15+ no longer lets everyone create in public) ---
  if (target.user !== admin.user) {
    const at = await connect(admin, target.database);
    try {
      const hasPublic = (await at.query("select 1 from pg_namespace where nspname = 'public'")).rowCount > 0;
      if (hasPublic) {
        const sql = createdDb
          ? `ALTER SCHEMA public OWNER TO ${qi(target.user)}`
          : `GRANT USAGE, CREATE ON SCHEMA public TO ${qi(target.user)}`;
        await at.query(sql).catch((err) => log.warn(`Could not grant rights on schema public: ${err.message}`));
      }
    } finally {
      await at.end();
    }
  }

  const c = await connect(target);
  await c.end();
  log.ok(`Connected to target as ${target.user}`);
}
