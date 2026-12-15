import type pg from 'pg';
import { ask, askSecret, askYesNo, choose } from '#shared/ui/prompts.ts';
import { c, out } from '#shared/ui/theme.ts';
import { checkLogin, loginDatabase, withConnection, type DbServer } from '../services/connection.ts';

export interface TargetChoice {
  /** The user and database that receive the data. */
  target: DbServer;
  resetPassword: boolean;
  /** What will happen on the target, for the summary. */
  actions: string[];
}

interface UserChoice {
  user: string;
  /** Undefined: an existing user whose current password is still to be asked. */
  password: string | undefined;
  resetPassword: boolean;
  action: string;
}

interface DatabaseChoice {
  database: string;
  exists: boolean;
  action: string;
}

/** Create or reuse a user and a database on the target server. */
export async function askTarget(
  admin: DbServer,
  suggested: { user?: string | undefined; password?: string | undefined; database?: string | undefined },
): Promise<TargetChoice> {
  return withConnection(admin, loginDatabase(admin), async (client) => {
    const owner = await askUser(client, suggested.user);
    const db = await askDatabase(client, owner.user, suggested.database);
    const server = { ...admin, label: 'Target', user: owner.user, database: db.database };
    // Check an existing login now rather than halfway through the migration.
    const password =
      owner.password ??
      (await askCurrentPassword(
        server,
        db.exists ? db.database : loginDatabase(admin),
        owner.user === admin.user ? admin.password : suggested.password,
      ));
    return {
      target: { ...server, password },
      resetPassword: owner.resetPassword,
      actions: [owner.action, db.action],
    };
  });
}

// --- user -------------------------------------------------------------------

async function askUser(client: pg.Client, suggested?: string): Promise<UserChoice> {
  const { rows } = await client.query<{ name: string }>(
    "select rolname as name from pg_roles where rolname !~ '^pg_' order by 1",
  );
  const users = rows.map((r) => r.name);
  out.heading(`Target user  ${c.dim('owns the migrated database')}`);
  for (;;) {
    const how = await choose('Which user should own the data?', [
      { name: 'Create a new user', value: 'new' as const },
      { name: 'Use an existing user', value: 'existing' as const },
    ]);
    if (how === 'existing') {
      const user = await choose(
        'Which one?',
        users.map((name) => ({ name, value: name })),
        suggested && users.includes(suggested) ? { default: suggested } : {},
      );
      return existingUser(user);
    }
    const user = await ask('New username:', { required: true, ...(suggested ? { default: suggested } : {}) });
    if (!users.includes(user)) {
      const password = await askNewPassword(user);
      return { user, password, resetPassword: false, action: `create user "${user}"` };
    }
    const next = await choose(`User "${user}" already exists.`, [
      { name: 'Use it with its current password', value: 'keep' as const },
      { name: 'Use it and set a new password', value: 'reset' as const },
      { name: 'Choose another user', value: 'other' as const },
    ]);
    if (next === 'keep') return existingUser(user);
    if (next === 'reset') {
      const password = await askNewPassword(user);
      return { user, password, resetPassword: true, action: `use user "${user}" and change its password` };
    }
  }
}

const existingUser = (user: string): UserChoice => ({
  user,
  password: undefined,
  resetPassword: false,
  action: `use existing user "${user}"`,
});

async function askNewPassword(user: string): Promise<string> {
  for (;;) {
    const password = await askSecret(`New password for "${user}":`, { required: true });
    if ((await askSecret('Repeat the password:', { required: true })) === password) return password;
    out.fail('The passwords do not match.');
  }
}

async function askCurrentPassword(server: DbServer, database: string, known: string | undefined): Promise<string> {
  let current = known;
  for (;;) {
    const password = await askSecret(`Password of "${server.user}":`, { required: true, current });
    try {
      await checkLogin({ ...server, password }, database);
      return password;
    } catch (err) {
      out.fail(`Cannot log in as "${server.user}": ${(err as Error).message}`);
      current = undefined;
    }
  }
}

// --- database ---------------------------------------------------------------

async function askDatabase(client: pg.Client, owner: string, suggested = owner): Promise<DatabaseChoice> {
  const { rows } = await client.query<{ name: string; encoding: string }>(
    `select datname as name, pg_encoding_to_char(encoding) as encoding from pg_database
     where not datistemplate and datallowconn order by 1`,
  );
  out.heading(`Target database  ${c.dim('receives the data')}`);
  for (;;) {
    const how = await choose('Which database should receive the data?', [
      { name: 'Create a new database (UTF8)', value: 'new' as const },
      { name: 'Use an existing database', value: 'existing' as const },
    ]);
    const database =
      how === 'new'
        ? await ask('New database name:', { required: true, default: suggested })
        : await choose(
            'Which one?',
            rows.map((r) => ({ name: r.name, value: r.name })),
            rows.some((r) => r.name === suggested) ? { default: suggested } : {},
          );
    const existing = rows.find((r) => r.name === database);
    if (!existing) return { database, exists: false, action: `create database "${database}" (UTF8, owner "${owner}")` };
    if (how === 'new' && !(await askYesNo(`Database "${database}" already exists. Use it?`, false))) continue;
    if (existing.encoding !== 'UTF8') {
      out.warn(`"${database}" uses ${existing.encoding}, not UTF8: non-ASCII data may fail to copy.`);
      if (!(await askYesNo('Use it anyway?', false))) continue;
    }
    return { database, exists: true, action: `use existing database "${database}"` };
  }
}
