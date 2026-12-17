import type pg from 'pg';
import { offerToSave } from '#shared/storage/pick-connection.ts';
import { usageError } from '#shared/cli/options.ts';
import { EXIT } from '#shared/cli/program.ts';
import { AppError } from '#shared/errors.ts';
import { ask, askSecret, askYesNo, choose, isInteractive } from '#shared/ui/prompts.ts';
import { keyValueTable } from '#shared/ui/table.ts';
import { c, out } from '#shared/ui/theme.ts';
import { copyToClipboard } from '#shared/utils/clipboard.ts';
import { askServer, openServer } from '../prompts/server.prompt.ts';
import { resolveServerUrl, savedServers } from '../saved-servers.ts';
import { describeServer, loginDatabase, serverUrl, withConnection, type DbServer } from '../services/connection.ts';
import { provisionTarget } from '../services/provision-target.ts';

export interface CreateOptions {
  server?: string;
  database?: string;
  user?: string;
  password?: string;
  resetPassword?: boolean;
  locale?: string;
  yes?: boolean;
}

interface Known {
  database?: string | undefined;
  user?: string | undefined;
  password?: string | undefined;
}

interface Plan {
  /** The new user, logged in to the new database. */
  target: DbServer;
  resetPassword: boolean;
  /** What will happen, for the summary. */
  actions: string[];
}

/** PostgreSQL cuts names after 63 bytes. */
const validName = (v: string): true | string =>
  Buffer.byteLength(v.trim()) <= 63 || 'PostgreSQL names are at most 63 bytes long.';

/** Create a UTF8 database and a login user, and give that user the database. */
export async function createWorkflow(options: CreateOptions, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const interactive = !options.yes;
  if (interactive && !isInteractive())
    throw usageError('The questions need a terminal', 'Add --yes to run without questions.');

  const admin = await openAdmin(options.server, interactive, env.TARGET_DATABASE_URL);
  const known: Known = {
    database: options.database ?? env.TARGET_DB_NAME,
    user: options.user ?? env.TARGET_DB_USER,
    password: options.password ?? env.TARGET_DB_PASSWORD,
  };
  const plan = interactive ? await askPlan(admin, known) : planFromOptions(admin, known, options.resetPassword);

  out.line();
  out.line(
    keyValueTable([
      ['Server', describeServer(admin, loginDatabase(admin))],
      ['Steps', plan.actions.map((a) => `- ${a}`).join('\n')],
    ]),
  );
  if (interactive && !(await askYesNo('Go ahead?', true))) throw new AppError('CANCELLED', 'Cancelled');

  await provisionTarget({ target: plan.target, admin, resetPassword: plan.resetPassword, locale: options.locale });
  await showConnection(plan.target, interactive);
  return EXIT.ok;
}

async function openAdmin(given: string | undefined, interactive: boolean, fromEnv: string | undefined) {
  // A server on the command line is a clear choice; one in the environment is only an offer.
  if (given) return openServer(resolveServerUrl(given), 'Server');
  if (interactive) return askServer('Server', fromEnv);
  if (fromEnv) return openServer(fromEnv, 'Server');
  throw usageError('No server', 'Pass --server <url or saved name>, or set TARGET_DATABASE_URL.');
}

function planFromOptions(admin: DbServer, known: Known, resetPassword = false): Plan {
  if (!known.database) throw usageError('No database name', 'Pass --database <name> or set TARGET_DB_NAME.');
  if (!known.user) throw usageError('No user name', 'Pass --user <name> or set TARGET_DB_USER.');
  const target: DbServer = {
    ...admin,
    label: 'Target',
    user: known.user,
    // The password in the URL belongs to the admin user only.
    password: known.password ?? (known.user === admin.user ? admin.password : undefined),
    database: known.database,
  };
  return {
    target,
    resetPassword,
    actions: [`database "${target.database}" (UTF8) and user "${target.user}", created if missing`],
  };
}

async function askPlan(admin: DbServer, known: Known): Promise<Plan> {
  return withConnection(admin, loginDatabase(admin), async (client) => {
    const db = await askDatabase(client, known.database);
    const owner = await askUser(client, known.user ?? db.name);
    return {
      target: { ...admin, label: 'Target', user: owner.user, password: owner.password, database: db.name },
      resetPassword: owner.resetPassword,
      actions: [
        db.exists ? `use existing database "${db.name}"` : `create database "${db.name}" (UTF8, owner "${owner.user}")`,
        owner.action,
        `give "${owner.user}" every right on "${db.name}"`,
      ],
    };
  });
}

async function askDatabase(client: pg.Client, suggested?: string): Promise<{ name: string; exists: boolean }> {
  const { rows } = await client.query<{ name: string; encoding: string }>(
    'select datname as name, pg_encoding_to_char(encoding) as encoding from pg_database',
  );
  out.heading(`New database  ${c.dim('created as UTF8')}`);
  for (;;) {
    const name = await ask('Database name:', {
      required: true,
      validate: validName,
      ...(suggested ? { default: suggested } : {}),
    });
    const existing = rows.find((r) => r.name === name);
    if (!existing) return { name, exists: false };
    const encoding = existing.encoding === 'UTF8' ? '' : c.warn(` (encoding ${existing.encoding}, not UTF8)`);
    if (await askYesNo(`Database "${name}" already exists${encoding}. Give the user access to it anyway?`, false))
      return { name, exists: true };
  }
}

interface UserChoice {
  user: string;
  password: string;
  resetPassword: boolean;
  action: string;
}

async function askUser(client: pg.Client, suggested: string): Promise<UserChoice> {
  const { rows } = await client.query<{ name: string }>('select rolname as name from pg_roles');
  const users = new Set(rows.map((r) => r.name));
  out.heading(`New user  ${c.dim('logs in to the database')}`);
  for (;;) {
    const user = await ask('Username:', { required: true, validate: validName, default: suggested });
    if (!users.has(user)) {
      const password = await askNewPassword(user);
      return { user, password, resetPassword: false, action: `create user "${user}" with the password you typed` };
    }
    const next = await choose(`User "${user}" already exists.`, [
      { name: 'Use it and set a new password', value: 'reset' as const },
      { name: 'Use it with its current password', value: 'keep' as const },
      { name: 'Choose another name', value: 'other' as const },
    ]);
    if (next === 'other') continue;
    if (next === 'reset') {
      const password = await askNewPassword(user);
      return { user, password, resetPassword: true, action: `use user "${user}" and change its password` };
    }
    // Checked by provisionTarget, which logs in as this user at the end.
    const password = await askSecret(`Current password of "${user}":`, { required: true });
    return { user, password, resetPassword: false, action: `use existing user "${user}"` };
  }
}

async function askNewPassword(user: string): Promise<string> {
  for (;;) {
    const password = await askSecret(`Password for "${user}":`, { required: true });
    if ((await askSecret('Repeat the password:', { required: true })) === password) return password;
    out.fail('The passwords do not match.');
  }
}

async function showConnection(target: DbServer, interactive: boolean): Promise<void> {
  const url = serverUrl(target);
  out.heading('Done');
  out.line(
    keyValueTable([
      ['Database', target.database],
      ['User', target.user],
      ['Connect with', serverUrl({ ...target, password: target.password ? '****' : undefined })],
    ]),
  );
  if (!interactive) return;
  if (await askYesNo('Copy the connection URL (with the password) to the clipboard?', true)) {
    if (await copyToClipboard(url)) out.success('Copied.');
    else out.warn('No clipboard tool found.');
  }
  await offerToSave(savedServers(), { url }, target.database);
}
