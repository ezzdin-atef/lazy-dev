import { offerToSave, pickConnection } from '#shared/storage/pick-connection.ts';
import { ask, askNumber, askSecret, askYesNo, choose } from '#shared/ui/prompts.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { AppError, isCancel } from '#shared/errors.ts';
import { savedServers } from '../saved-servers.ts';
import {
  checkLogin,
  describeServer,
  loginDatabase,
  parseDbUrl,
  serverUrl,
  type DbServer,
} from '../services/connection.ts';

const HINTS = {
  Source: 'the database to copy from, e.g. your Neon connection string',
  Target: 'the server to copy to, as a user that can create users and databases (e.g. postgres)',
  Server: 'a user that can create users and databases (e.g. postgres)',
  Database: 'the server to download from',
  Connection: 'any PostgreSQL server, local or remote',
} as const;

export type ServerLabel = keyof typeof HINTS;

/** Parse a URL and log in with it once. */
export async function openServer(url: string, label: string): Promise<DbServer> {
  const server = parseDbUrl(url, label);
  const name = describeServer(server, loginDatabase(server));
  await withSpinner(`Connecting to ${name}`, () => checkLogin(server));
  out.success(`${label}: ${c.bold(name)}`);
  return server;
}

function describeUrl(url: string): string {
  try {
    return describeServer(parseDbUrl(url, 'saved'));
  } catch {
    return 'not a valid URL';
  }
}

const askUrl = (label: string, current?: string): Promise<string> =>
  ask(`${label} URL (postgresql://user:password@host:5432/database):`, {
    required: true,
    ...(current ? { default: current } : {}),
    validate: (v) => {
      try {
        parseDbUrl(v, label);
        return true;
      } catch (err) {
        return (err as Error).message;
      }
    },
  });

const SSL_MODES = [
  { name: 'prefer  encrypted when the server can (default)', value: 'prefer' },
  { name: 'require  always encrypted (Neon, Supabase, RDS, ...)', value: 'require' },
  { name: 'disable  never encrypted (local servers)', value: 'disable' },
  { name: 'verify-full  encrypted, and the certificate must be valid', value: 'verify-full' },
];

/** A new connection: paste a URL, or answer host, port, user, password, database and SSL one by one. */
export async function askConnectionUrl(label: string, current?: string): Promise<string> {
  const how = await choose('How do you want to enter it?', [
    { name: 'Fill in host, port, user and password', value: 'fields' as const },
    { name: 'Paste a connection URL', value: 'url' as const },
  ]);
  if (how === 'url') return askUrl(label, current);
  let known: DbServer | undefined;
  try {
    known = current ? parseDbUrl(current, label) : undefined;
  } catch {
    known = undefined;
  }
  const host = await ask('Host (name or IP of the server):', { required: true, default: known?.host ?? '' });
  const port = await askNumber('Port:', { default: known?.port ?? 5432, min: 1, max: 65535 });
  const user = await ask('User:', { required: true, default: known?.user ?? 'postgres' });
  const password = await askSecret(`Password of "${user}":`, { current: known?.password });
  const database = await ask('Database (empty = postgres):', { default: known?.database ?? '' });
  const sslmode = await choose('SSL:', SSL_MODES, { default: known?.sslmode ?? 'prefer' });
  return serverUrl({ host, port, user, password: password || undefined, database, sslmode, options: known?.options });
}

/** Pick a saved server, the one from the environment, or enter a URL. Asks again until a login works. */
export async function askServer(label: ServerLabel, given?: string, otherSide?: DbServer): Promise<DbServer> {
  const saved = savedServers();
  out.heading(`${label}  ${c.dim(HINTS[label])}`);
  for (;;) {
    const picked = await pickConnection<{ url: string }, 'environment'>(saved, {
      message: `${label} connection:`,
      newLabel: 'Enter a connection URL',
      describe: ({ url }) => describeUrl(url),
      edit: async ({ url }) => ({ url: await askConnectionUrl('New', url) }),
      isOtherSide: ({ url }) => otherSide !== undefined && describeUrl(url) === describeServer(otherSide),
      extra: given
        ? [{ name: `${icon.settings}From the environment  ${c.dim(describeUrl(given))}`, value: 'environment' }]
        : [],
    });
    const url =
      picked.kind === 'saved'
        ? picked.connection.settings.url
        : picked.kind === 'environment'
          ? given!
          : await askConnectionUrl(label);
    try {
      const server = await openServer(url, label);
      if (picked.kind === 'saved') saved.save(picked.connection.name, { url });
      else await offerToSave(saved, { url }, server.database || server.host);
      return server;
    } catch (err) {
      if (isCancel(err)) throw err;
      out.fail(err instanceof Error ? err.message : String(err));
      if (err instanceof AppError && err.hint) out.info(err.hint);
      if (!(await askYesNo('Try again or choose another connection?', true)))
        throw new AppError('CANCELLED', 'Cancelled');
    }
  }
}

export async function askProjectName(suggestion?: string): Promise<string> {
  return ask('Project name (names the backup folder):', {
    required: true,
    ...(suggestion ? { default: suggestion } : {}),
    validate: (v) => /[a-z0-9]/i.test(v) || 'Use at least one letter or digit.',
  });
}
