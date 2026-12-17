import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMigrateProgram } from '../lib/command.ts';
import { parseDbUrl, serverUrl } from '../lib/services/connection.ts';
import { createWorkflow } from '../lib/workflows/create.ts';
import { databasesWorkflow } from '../lib/workflows/databases.ts';
import { downloadWorkflow } from '../lib/workflows/download.ts';
import { resetServer, server } from './fixtures/fake-postgres.ts';

vi.mock('pg', () => import('./fixtures/fake-postgres.ts'));

const ADMIN = 'postgresql://postgres:admin@dst:5432/postgres';

describe('create, download and the command line', () => {
  let folder: string;
  const position = (text: string): number => server.log.findIndex((line) => line.includes(text));

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-actions-'));
    resetServer();
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('creates a UTF8 database and a user, and gives the user that database', async () => {
    const code = await createWorkflow(
      { yes: true, server: ADMIN, database: 'blog', user: 'writer', password: "it's" },
      {},
    );
    expect(code).toBe(0);
    const steps = [
      "CREATE ROLE \"writer\" WITH LOGIN PASSWORD 'it''s'",
      'CREATE DATABASE "blog" WITH OWNER "writer" ENCODING \'UTF8\' TEMPLATE template0',
      'GRANT ALL PRIVILEGES ON DATABASE "blog" TO "writer"',
      'postgres@dst/blog: ALTER SCHEMA public OWNER TO "writer"',
    ].map(position);
    expect(steps).not.toContain(-1);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });

  it('needs a database, a user and a server without questions', async () => {
    await expect(createWorkflow({ yes: true, server: ADMIN, user: 'u' }, {})).rejects.toThrow('No database name');
    await expect(createWorkflow({ yes: true, database: 'd', user: 'u' }, {})).rejects.toThrow('No server');
  });

  it('downloads one database to a SQL file, without writing to it', async () => {
    const backupDir = path.join(folder, 'backups');
    const code = await downloadWorkflow(
      { yes: true, server: 'postgresql://me:pw@src:5432/postgres', database: ['shop'], backupDir },
      {},
    );
    expect(code).toBe(0);
    const [name] = fs.readdirSync(backupDir);
    expect(name).toMatch(/^shop-[0-9a-f]{6}$/);
    const sql = fs.readFileSync(path.join(backupDir, name!, 'shop.sql'), 'utf8');
    expect(sql).toContain('COPY "public"."users" ("id", "name") FROM stdin;\n1\tO\'Brien\n2\tZoë\n\\.\n');
    expect(sql).not.toContain('pw');
    expect(server.log.filter((l) => /: (CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|GRANT)/.test(l))).toEqual([]);
  });

  it('downloads every database with --all, each into its own folder', async () => {
    const backupDir = path.join(folder, 'backups');
    const code = await downloadWorkflow({ yes: true, server: ADMIN, all: true, backupDir }, {});
    expect(code).toBe(0);
    const folders = fs.readdirSync(backupDir).sort();
    expect(folders).toHaveLength(2);
    expect(folders[0]).toMatch(/^postgres-/);
    expect(folders[1]).toMatch(/^shop-/);
    expect(fs.existsSync(path.join(backupDir, folders[1]!, 'shop.sql'))).toBe(true);
  });

  it('lists the databases of a connection', async () => {
    const write = vi.mocked(process.stdout.write);
    expect(await databasesWorkflow({ yes: true, server: ADMIN, backupDir: 'unused' }, {})).toBe(0);
    const printed = write.mock.calls.map(([text]) => String(text)).join('');
    expect(printed).toContain('shop');
    expect(printed).toContain('8 MB');
    expect(printed).toContain('2 databases');
  });

  it('turns a server back into the URL it came from', () => {
    const url = 'postgresql://a%40b:p%25w@[::1]:5433/my%20db?sslmode=require';
    expect(serverUrl(parseDbUrl(url, 'x'))).toBe(url);
    expect(serverUrl(parseDbUrl('postgres://u@h/d', 'x'))).toBe('postgresql://u@h:5432/d');
  });

  it('gives options after a subcommand to that subcommand', async () => {
    const create = vi.fn(async () => 0);
    const migrate = vi.fn(async () => 0);
    const program = createMigrateProgram({ create, migrate });
    await program.parseAsync(['create', '-y', '--database', 'blog', '--user', 'writer'], { from: 'user' });
    expect(migrate).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ yes: true, database: 'blog', user: 'writer' }));
  });
});
