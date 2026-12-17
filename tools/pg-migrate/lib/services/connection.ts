import pg from 'pg';
import { AppError } from '#shared/errors.ts';
import { out } from '#shared/ui/theme.ts';

/** A server login plus the database to use on it. */
export interface DbServer {
  /** "Source" or "Target", used in messages. */
  label: string;
  host: string;
  port: number;
  user: string;
  password: string | undefined;
  /** Empty when the URL has none. */
  database: string;
  sslmode: string;
  options: string | undefined;
}

const URL_EXAMPLE = 'It looks like postgresql://user:password@host:5432/database?sslmode=require';

/** Any provider's connection string: Neon, Supabase, RDS, Coolify, Railway, a local server, ... */
export function parseDbUrl(raw: string, label: string): DbServer {
  const url = URL.parse(raw.trim());
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol))
    throw new AppError('USAGE', `The ${label.toLowerCase()} is not a PostgreSQL URL`, { hint: URL_EXAMPLE });
  const params = url.searchParams;
  const ssl = ['true', '1'].includes(params.get('ssl') ?? '') ? 'require' : undefined;
  try {
    return {
      label,
      host: url.hostname.replace(/^\[|\]$/g, '') || 'localhost',
      port: url.port ? Number(url.port) : 5432,
      user: decodeURIComponent(url.username),
      password: url.password ? decodeURIComponent(url.password) : undefined,
      database: decodeURIComponent(url.pathname.replace(/^\//, '')),
      sslmode: params.get('sslmode') || ssl || 'prefer', // the default of psql
      options: params.get('options') || undefined,
    };
  } catch {
    throw new AppError('USAGE', `The ${label.toLowerCase()} URL has a badly encoded character`, {
      hint: 'Write a % in the password as %25.',
    });
  }
}

/** user@host:port/database, without the password. */
export const describeServer = (server: DbServer, database = server.database): string =>
  `${server.user}@${server.host}:${server.port}/${database}`;

/** The postgresql:// URL of a server, the reverse of parseDbUrl. */
export function serverUrl(server: Omit<DbServer, 'label'>, database = server.database): string {
  const login = encodeURIComponent(server.user) + (server.password ? `:${encodeURIComponent(server.password)}` : '');
  const host = server.host.includes(':') ? `[${server.host}]` : server.host;
  const params = new URLSearchParams();
  if (server.sslmode !== 'prefer') params.set('sslmode', server.sslmode);
  if (server.options) params.set('options', server.options);
  const query = params.size ? `?${params.toString()}` : '';
  return `postgresql://${login}@${host}:${server.port}/${encodeURIComponent(database)}${query}`;
}

export const isSameDatabase = (a: DbServer, b: DbServer): boolean =>
  a.host === b.host && a.port === b.port && a.database === b.database;

function sslFor(mode: string): false | { rejectUnauthorized: boolean } {
  if (mode === 'disable') return false;
  // The other modes encrypt but accept self-signed certificates, which are common on self-hosted servers.
  return { rejectUnauthorized: mode === 'verify-ca' || mode === 'verify-full' };
}

export async function connect(server: DbServer, database = server.database): Promise<pg.Client> {
  const attempt = async (ssl: false | { rejectUnauthorized: boolean }): Promise<pg.Client> => {
    const client = new pg.Client({
      host: server.host,
      port: server.port,
      user: server.user,
      password: server.password,
      database: database || undefined,
      options: server.options,
      ssl,
      application_name: 'pg-migrate',
      connectionTimeoutMillis: 30_000,
      keepAlive: true,
    });
    client.on('error', (err) => out.warn(`${server.label} connection error: ${err.message}`));
    await client.connect();
    return client;
  };
  try {
    return await attempt(sslFor(server.sslmode));
  } catch (err) {
    const canBePlain = ['prefer', 'allow'].includes(server.sslmode);
    if (canBePlain && /does not support SSL/i.test((err as Error).message)) return attempt(false);
    throw err;
  }
}

/** Every server has a "postgres" database, so a URL without one can still be used to log in. */
export const loginDatabase = (server: DbServer): string => server.database || 'postgres';

/** Run `fn` with a connection that is always closed. */
export async function withConnection<T>(
  server: DbServer,
  database: string,
  fn: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = await connect(server, database);
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function checkLogin(server: DbServer, database = loginDatabase(server)): Promise<void> {
  await withConnection(server, database, async () => undefined);
}
