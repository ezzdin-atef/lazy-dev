# pg-migrate

Clones a PostgreSQL database (structure + data) from one server to another, for example
Neon -> Coolify. It works with any PostgreSQL provider (Neon, Supabase, RDS, Railway,
Coolify, local, ...) because it only uses standard PostgreSQL catalogs and `COPY`.
No `pg_dump`/`pg_restore` or Docker needed - just Node.js 20.12+.

## Usage

See the [root README](../../README.md#setup) for setup. Run from the repo root:

```powershell
pg-migrate          # or: npm run pg-migrate
```

It asks for:

1. **Project name** - names the backup folder (`backups/<project>-<short hash>`).
2. **Source URL** - the database to copy (e.g. your Neon connection string).
3. **Target URL** - the target server, logged in as a user that can create users and
   databases (on Coolify: the `postgres` user of the PostgreSQL resource).
4. **User** - create a new user or use an existing one, then the username and password.
5. **Database** - create a new database (UTF8) or use an existing one, then its name.

Each answer is checked right away: if you pick "create" but the user/database already
exists (or "existing" but it doesn't), it asks what to do; a wrong password for an
existing user is asked again. You get a summary before anything is changed. If the target
database already has tables, it asks before dropping and recreating them.

You can pass the project and URLs up front (`--project`, `--source`, `--target`) or put
them in `.env` (see `.env.example`); they then show up as defaults you accept with Enter.
Anything missing is always asked for, also in `-y` mode when running in a terminal.

## Backup

Before the target is touched, a full backup of the source (structure + data) is downloaded to
`backups/<project>-<hash>/`, e.g. `backups/my-app-3f9a1c/`:

- `<database>.sql` - plain SQL dump, read from the same snapshot that is migrated.
- `backup.json` - when, from where, table/row counts and the restore command.

Restore it into an empty database with:

```powershell
psql "postgresql://user:password@host:5432/dbname" -f backups/my-app-3f9a1c/neondb.sql
```

Use `--backup-dir <dir>` to change the parent folder, or `--skip-backup` to skip it. If the
migration fails, the backup is kept and its path is printed.

### Without questions

```powershell
pg-migrate -y --project my-app --source "<source url>" --target "<server url>" --user app_user --password "secret" --database app_db
```

The user and database are created if missing, reused otherwise.

## What gets copied

- Schemas, extensions, enums/domains/composite types, functions, sequences, tables
  (identity, generated, serial columns, partitions), primary/unique/check/foreign keys,
  indexes, views, materialized views, triggers, row-level-security policies. All owned by
  the chosen user.
- All data, streamed with `COPY` (several tables in parallel, `--jobs`), from one
  consistent snapshot of the source. Sequence values are carried over, and row counts are
  compared at the end.

Statements that fail are written to `migration-errors-*.sql` and the exit code is 1.

## Options

| Flag | Meaning |
| --- | --- |
| `--project <name>` | Project name for the backup folder (env `PROJECT_NAME`) |
| `--backup-dir <dir>` | Parent folder for backups (default `backups`) |
| `--skip-backup` | Do not download a backup of the source |
| `--clean` | Drop and recreate migrated schemas on the target without asking |
| `--schema <name>` | Only migrate this schema (repeatable) |
| `--exclude-schema <name>` | Skip a schema (repeatable) |
| `--schema-only` | Structure only, no data |
| `--jobs <n>` | Tables copied in parallel (default 4) |
| `--locale <name>` | Locale for a new database, e.g. `C.UTF-8` (if the server default is not UTF-8) |
| `--user`, `--password`, `--database` | Target user/database for `-y` mode (default: from the target URL) |
| `--reset-password` | `-y` mode: an existing user gets `--password` |
| `--skip-verify` | Skip row-count check |
| `-y, --yes` | No questions (missing values are still asked in a terminal) |

## Notes

- **Neon**: use the direct host (without `-pooler`) as the source.
- **Coolify**: the PostgreSQL resource must be reachable from your machine (enable
  "Make it publicly available") or run the script on the server.
- **SSL** follows `sslmode` in the URL: `disable`, `prefer` (default, falls back to
  plain), `require` (accepts self-signed certs), `verify-full`.
- Extensions must be installed on the target server (e.g. `vector` needs the pgvector
  image); missing ones are reported and skipped.
- Not migrated (reported when found): aggregates, range types, foreign tables, large
  objects, grants to other roles, comments.

