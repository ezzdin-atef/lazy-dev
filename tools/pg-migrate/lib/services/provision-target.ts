import type pg from 'pg';
import { AppError } from '#shared/errors.ts';
import { out } from '#shared/ui/theme.ts';
import { checkLogin, loginDatabase, withConnection, type DbServer } from './connection.ts';
import { quoteLiteral, quoteName } from './sql.ts';

export interface ProvisionOptions {
  /** The user and database that receive the data. */
  target: DbServer;
  /** A login that may create users and databases. */
  admin: DbServer;
  resetPassword: boolean;
  locale?: string | undefined;
}

/** Make sure the target user and its UTF8 database exist. Existing ones are kept. */
export async function provisionTarget(opts: ProvisionOptions): Promise<void> {
  const { target, admin } = opts;
  if (!target.user) throw new AppError('USAGE', 'The target URL has no user name');
  if (!target.database) throw new AppError('USAGE', 'No target database: pass --database or add it to the target URL');

  const createdDatabase = await withConnection(admin, loginDatabase(admin), async (client) => {
    await ensureUser(client, opts);
    const created = await ensureDatabase(client, opts);
    await client
      .query(`GRANT ALL PRIVILEGES ON DATABASE ${quoteName(target.database)} TO ${quoteName(target.user)}`)
      .catch((err: Error) => out.warn(`Could not grant privileges on database ${target.database}: ${err.message}`));
    return created;
  });
  if (target.user !== admin.user) await allowPublicSchema(opts, createdDatabase);

  await checkLogin(target);
  out.success(`Connected to the target as ${target.user}`);
}

async function ensureUser(client: pg.Client, { target, resetPassword }: ProvisionOptions): Promise<void> {
  const name = quoteName(target.user);
  const role = await client.query('select rolcanlogin from pg_roles where rolname = $1', [target.user]);
  if (role.rowCount === 0) {
    if (!target.password)
      throw new AppError('USAGE', `User "${target.user}" does not exist, and creating it needs a password`, {
        hint: 'Pass --password or set TARGET_DB_PASSWORD.',
      });
    await client.query(`CREATE ROLE ${name} WITH LOGIN PASSWORD ${quoteLiteral(target.password)}`);
    out.success(`Created user ${target.user}`);
    return;
  }
  out.info(`User ${target.user} already exists`);
  if (!role.rows[0].rolcanlogin) await client.query(`ALTER ROLE ${name} WITH LOGIN`);
  if (resetPassword && target.password) {
    await client.query(`ALTER ROLE ${name} WITH PASSWORD ${quoteLiteral(target.password)}`);
    out.success(`Changed the password of ${target.user}`);
  }
}

/** Returns true when the database had to be created. */
async function ensureDatabase(client: pg.Client, { target, locale }: ProvisionOptions): Promise<boolean> {
  const existing = await client.query(
    'select pg_encoding_to_char(encoding) as enc, pg_get_userbyid(datdba) as owner from pg_database where datname = $1',
    [target.database],
  );
  if (existing.rowCount) {
    const { enc, owner } = existing.rows[0] as { enc: string; owner: string };
    out.info(`Database ${target.database} already exists (encoding ${enc}, owner ${owner})`);
    if (enc !== 'UTF8') out.warn(`The target uses ${enc}, not UTF8: non-ASCII data may fail to copy`);
    return false;
  }
  const localeSql = locale ? ` LC_COLLATE ${quoteLiteral(locale)} LC_CTYPE ${quoteLiteral(locale)}` : '';
  try {
    await client.query(
      `CREATE DATABASE ${quoteName(target.database)} WITH OWNER ${quoteName(target.user)} ENCODING 'UTF8' TEMPLATE template0${localeSql}`,
    );
  } catch (err) {
    const { message } = err as Error;
    if (!/encoding|locale|collat/i.test(message)) throw err;
    throw new AppError('INVALID_INPUT', `Could not create database ${target.database}`, {
      detail: message,
      hint: 'Pass --locale with a UTF-8 locale of that server, e.g. C.UTF-8 or en_US.UTF-8.',
      cause: err,
    });
  }
  out.success(`Created database ${target.database} (UTF8, owner ${target.user})`);
  return true;
}

/** Since PostgreSQL 15, a normal user may not create anything in the public schema. */
async function allowPublicSchema({ target, admin }: ProvisionOptions, isNewDatabase: boolean): Promise<void> {
  await withConnection(admin, target.database, async (client) => {
    const found = await client.query("select 1 from pg_namespace where nspname = 'public'");
    if (!found.rowCount) return;
    const user = quoteName(target.user);
    await client
      .query(isNewDatabase ? `ALTER SCHEMA public OWNER TO ${user}` : `GRANT USAGE, CREATE ON SCHEMA public TO ${user}`)
      .catch((err: Error) => out.warn(`Could not grant rights on schema public: ${err.message}`));
  });
}
