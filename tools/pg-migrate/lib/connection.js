// Parse postgres:// URLs and open connections, independent of the provider.
// SSL is driven by the URL's sslmode (libpq semantics), so the same code works for
// Neon, Supabase, RDS, Coolify, Railway, a local server, etc.

import pg from 'pg';
import { log } from '../../../shared/util.js';

export function parseDbUrl(raw, label) {
  if (!raw) throw new Error(`${label} URL is missing`);
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${label} URL is not a valid URL`);
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new Error(`${label} URL must start with postgres:// or postgresql://`);
  }
  const p = u.searchParams;
  let sslmode = p.get('sslmode');
  if (!sslmode && ['true', '1'].includes(p.get('ssl'))) sslmode = 'require';
  return {
    label,
    host: u.hostname.replace(/^\[|\]$/g, '') || 'localhost',
    port: u.port ? Number(u.port) : 5432,
    user: decodeURIComponent(u.username),
    password: u.password ? decodeURIComponent(u.password) : undefined,
    database: decodeURIComponent(u.pathname.replace(/^\//, '')),
    sslmode: sslmode || 'prefer', // libpq default
    options: p.get('options') || undefined,
  };
}

export const describe = (c, database = c.database) => `${c.user}@${c.host}:${c.port}/${database}`;

function sslFor(mode) {
  if (mode === 'disable') return false;
  if (mode === 'verify-ca' || mode === 'verify-full') return { rejectUnauthorized: true };
  // allow / prefer / require: encrypt, but accept self-signed certs (common on self-hosted servers)
  return { rejectUnauthorized: false };
}

export async function connect(cfg, database = cfg.database) {
  const attempt = async (ssl) => {
    const client = new pg.Client({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      database: database || undefined,
      options: cfg.options,
      ssl,
      application_name: 'db-migrate',
      connectionTimeoutMillis: 30_000,
      keepAlive: true,
    });
    client.on('error', (err) => log.warn(`${cfg.label} connection error: ${err.message}`));
    await client.connect();
    return client;
  };
  try {
    return await attempt(sslFor(cfg.sslmode));
  } catch (err) {
    // sslmode=prefer/allow: fall back to a plain connection when the server has no SSL
    if (['prefer', 'allow'].includes(cfg.sslmode) && /does not support SSL/i.test(err.message)) {
      return attempt(false);
    }
    throw err;
  }
}
