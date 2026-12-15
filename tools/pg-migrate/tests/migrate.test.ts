import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MigrateOptions } from '../lib/options.ts';
import { parseDbUrl } from '../lib/services/connection.ts';
import { migrateWorkflow } from '../lib/workflows/migrate.ts';
import { resetServer, server } from './fixtures/fake-postgres.ts';

vi.mock('pg', () => import('./fixtures/fake-postgres.ts'));

describe('migrateWorkflow', () => {
  let folder: string;
  const cwd = process.cwd();
  const options = (changes: Partial<MigrateOptions> = {}): MigrateOptions => ({
    yes: true,
    source: 'postgresql://me:pw@src:5432/shop',
    target: 'postgresql://postgres:admin@dst:5432/postgres',
    user: 'app',
    password: "it's",
    database: 'newdb',
    project: 'My App!',
    backupDir: path.join(folder, 'backups'),
    jobs: 2,
    ...changes,
  });
  const position = (text: string): number => server.log.findIndex((line) => line.includes(text));

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-migrate-'));
    process.chdir(folder);
    resetServer();
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(cwd);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('copies structure and data in a safe order', async () => {
    expect(await migrateWorkflow(options())).toBe(0);
    const order = [
      "CREATE ROLE \"app\" WITH LOGIN PASSWORD 'it''s'",
      'CREATE DATABASE "newdb" WITH OWNER "app" ENCODING \'UTF8\'',
      "app@dst/newdb: CREATE TYPE \"public\".\"status\" AS ENUM ('new', 'can''t')",
      'app@dst/newdb: CREATE TABLE "public"."users"',
      'app@dst/newdb: COPY "public"."users" ("id", "name") FROM STDIN',
      'app@dst/newdb: ALTER TABLE "public"."users" ADD CONSTRAINT "users_pkey"',
      'app@dst/newdb: ALTER TABLE "public"."orders" ADD CONSTRAINT "orders_user"',
      'app@dst/newdb: CREATE VIEW "public"."z"',
      'app@dst/newdb: CREATE VIEW "public"."a_names"', // reads z
      'app@dst/newdb: SELECT pg_catalog.setval(\'"public"."lonely"\', 42, true)',
    ].map(position);
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(server.received.get('public.users')).toBe("1\tO'Brien\n2\tZoë\n");
  });

  it('never writes to the source', async () => {
    await migrateWorkflow(options());
    const onSource = server.log.filter((line) => line.startsWith('me@src/'));
    expect(onSource.filter((line) => /: (CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|GRANT)|FROM STDIN/.test(line))).toEqual(
      [],
    );
    expect(onSource.length).toBeGreaterThan(20);
  });

  it('backs up before touching the target', async () => {
    await migrateWorkflow(options());
    const [name] = fs.readdirSync(path.join(folder, 'backups'));
    expect(name).toMatch(/^my-app-[0-9a-f]{6}$/);
    const sql = fs.readFileSync(path.join(folder, 'backups', name!, 'shop.sql'), 'utf8');
    expect(sql).toContain('COPY "public"."users" ("id", "name") FROM stdin;\n1\tO\'Brien\n2\tZoë\n\\.\n');
    expect(sql).not.toContain('pw');
    expect(position('me@src/shop: COPY "public"."users"')).toBeLessThan(position('CREATE ROLE'));
  });

  it('refuses a target that is not empty, and replaces it with --clean', async () => {
    resetServer({ existing: ['public.users'] });
    await expect(migrateWorkflow(options())).rejects.toMatchObject({ code: 'USAGE' });
    expect(position('DROP SCHEMA')).toBe(-1);
    expect(await migrateWorkflow(options({ clean: true }))).toBe(0);
    expect(position('DROP SCHEMA "public" CASCADE')).toBeGreaterThan(0);
  });

  it('carries on after a failed statement and writes it to a file', async () => {
    resetServer({ failures: [{ match: /CREATE INDEX o_idx/, times: 99, message: 'boom' }] });
    expect(await migrateWorkflow(options())).toBe(1);
    const report = fs.readdirSync(folder).find((name) => name.startsWith('migration-errors-'));
    expect(fs.readFileSync(path.join(folder, report!), 'utf8')).toContain('-- ERROR: boom\nCREATE INDEX o_idx');
  });

  it('retries objects that depend on each other', async () => {
    resetServer({ failures: [{ match: /CREATE TYPE/, times: 1, message: 'missing type' }] });
    expect(await migrateWorkflow(options())).toBe(0);
  });

  it('never copies a database onto itself', async () => {
    const same = { target: 'postgresql://me:pw@src:5432/shop', user: 'me', database: 'shop' };
    await expect(migrateWorkflow(options(same))).rejects.toThrow('same database');
  });

  it('needs --yes without a terminal', async () => {
    await expect(migrateWorkflow(options({ yes: false }))).rejects.toThrow('need a terminal');
    expect(server.log).toEqual([]);
  });
});

describe('parseDbUrl', () => {
  it('reads every part', () => {
    expect(parseDbUrl('postgres://a%40b:p%25w@[::1]/my%20db?ssl=true', 'Source')).toMatchObject({
      user: 'a@b',
      password: 'p%w',
      host: '::1',
      port: 5432,
      database: 'my db',
      sslmode: 'require',
    });
  });

  it('never repeats the URL in an error, because it contains the password', () => {
    for (const bad of ['mysql://u:hunter2@h/db', 'postgres://u:hunter2%zz@h/db'])
      expect(() => parseDbUrl(bad, 'Source')).toThrow(
        expect.not.objectContaining({ message: expect.stringContaining('hunter2') as string }),
      );
  });
});
