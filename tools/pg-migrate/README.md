# pg-migrate

Clones a PostgreSQL database (structure + data) from one server to another, for example
Neon -> Coolify. It works with any PostgreSQL provider (Neon, Supabase, RDS, Railway,
Coolify, local, ...) because it only uses standard PostgreSQL catalogs and `COPY`.
No `pg_dump`/`pg_restore` or Docker needed - just Node.js.

Run without options for a menu with every action:

| Action                                                        | Command                      |
| ------------------------------------------------------------- | ---------------------------- |
| Clone a database to another server                            | `pg-migrate` (options below) |
| Create a UTF8 database and a user with a password             | `pg-migrate create`          |
| Database navigator: look inside databases, tables and rows    | `pg-migrate browse`          |
| Print tables and rows in the shell, as table, JSON, CSV, ...  | `pg-migrate show`            |
| List the databases of a connection, and download any of them  | `pg-migrate databases`       |
| Download one, several or all databases to this computer       | `pg-migrate download`        |
| Add, test, edit or remove saved connections (local or remote) | `pg-migrate connections`     |

## Usage

See the [root README](../../README.md#setup) for setup. Run from the repo root:

```powershell
pg-migrate          # or: npm run pg-migrate
```

It asks for:

1. **Source** and **target**: pick a saved connection or enter a URL. The target login must be able to
   create users and databases (on Coolify: the `postgres` user of the PostgreSQL resource). A new one
   can be saved, and saved ones can be edited, renamed or removed in the same list.
2. **User** and **database** on the target: create new ones or pick existing ones from a list.
3. **Project name**, which names the backup folder (`backups/<project>-<short hash>`).

Every login is checked right away. You get a summary before anything is changed. If the target
database already has tables, it asks before dropping and recreating them.

Servers in `.env` (see `.env.example`) show up as an extra choice. `--source` and `--target` skip their
question; they take a URL or the name of a saved connection.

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
pg-migrate -y --project my-app --source neon --target coolify --user app_user --password "secret" --database app_db
```

`neon` and `coolify` are saved connections here; URLs work too. The user and database are created if
missing, reused otherwise. Without a terminal, `-y` is required.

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

| Flag                                 | Meaning                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| `--source`, `--target`               | URL or saved connection (env `SOURCE_DATABASE_URL`, `TARGET_DATABASE_URL`)     |
| `--project <name>`                   | Project name for the backup folder (env `PROJECT_NAME`)                        |
| `--backup-dir <dir>`                 | Parent folder for backups (default `backups`)                                  |
| `--skip-backup`                      | Do not download a backup of the source                                         |
| `--clean`                            | Drop and recreate migrated schemas on the target without asking                |
| `--schema <name>`                    | Only migrate this schema (repeatable)                                          |
| `--exclude-schema <name>`            | Skip a schema (repeatable)                                                     |
| `--schema-only`                      | Structure only, no data                                                        |
| `--jobs <n>`                         | Tables copied in parallel (default 4)                                          |
| `--locale <name>`                    | Locale for a new database, e.g. `C.UTF-8` (if the server default is not UTF-8) |
| `--user`, `--password`, `--database` | Target user/database for `-y` mode (default: from the target URL)              |
| `--reset-password`                   | `-y` mode: an existing user gets `--password`                                  |
| `--skip-verify`                      | Skip row-count check                                                           |
| `-y, --yes`                          | No questions (missing values are still asked in a terminal)                    |

## Create a database and user

```powershell
pg-migrate create
```

Pick a server (a login that can create users and databases, e.g. `postgres`), then type the
database name, the username and its password (asked twice). You get a summary first. It then:

- creates the database with `ENCODING 'UTF8'` (owned by the new user),
- creates the user with `LOGIN` and the password,
- grants the user every right on the database and makes it owner of the `public` schema,
- logs in as the new user to check it works, and offers to copy its connection URL to the
  clipboard and to save it as a connection.

An existing database or user is reused after you agree (an existing user can get a new password).
Without questions:

```powershell
pg-migrate create -y --server coolify --database blog --user blog_user --password "secret"
```

`--locale C.UTF-8` sets the locale if the server's default one is not UTF-8. `TARGET_DATABASE_URL`,
`TARGET_DB_NAME`, `TARGET_DB_USER` and `TARGET_DB_PASSWORD` from `.env` work as defaults.

## Database navigator

```powershell
pg-migrate browse
pg-migrate browse --server coolify --database shop
```

Walk a server step by step: pick a connection, a database (with sizes), a schema (skipped when there
is only `public`) and a table (type to search; with row estimates and sizes). For a table you get:

- **Structure**: columns with type, null, default and primary key, plus indexes and constraints.
- **Rows**, one page at a time, sorted by the primary key. It asks how to show them: table (the columns that
  fit), wide table (every column), records, JSON, CSV or Markdown. From the page you can:
  - go to the next, previous, first or last page (Enter repeats the last move),
  - open a row to see every column with full values,
  - change the format,
  - filter with a SQL condition, e.g. `email like '%@gmail.com'`,
  - sort by any column, ascending or descending,
  - pick which columns to show.

The navigator only reads: its connection is read-only, so nothing can be changed by accident, and
queries stop after 60 seconds. The list of databases (`pg-migrate databases`) also leads here.

## Print tables and rows

`show` prints and exits, so it works in PowerShell, Bash, scripts and pipes. Like the navigator, it only
reads.

```powershell
pg-migrate show --server coolify --database shop                             # every table
pg-migrate show --server coolify --database shop --table users               # the first 20 rows
pg-migrate show --server coolify --database shop --table users --structure   # columns, indexes, keys
pg-migrate show --server coolify --database shop --table users --columns id,email --where "email like '%@gmail.com'" --sort created_at --desc --limit 50 --page 2
```

`--server` takes a URL or a saved connection (default: `SOURCE_DATABASE_URL`). Without `--database` it uses
the one in the URL. `--table` takes `users` or `sales.users`. `--format` picks the output:

| Format     | Good for                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------- |
| `table`    | Reading (default). Fits the terminal: long values are cut, columns that do not fit are named |
| `wide`     | Every column: those that do not fit continue in another table below                          |
| `record`   | Wide tables: one block per row, every column, full values, indented JSON                     |
| `json`     | Scripts: numbers, booleans and json columns keep their type                                  |
| `csv`      | Spreadsheets. NULL is empty, empty text is `""`                                              |
| `markdown` | Pasting into issues and docs                                                                 |

`json`, `csv` and `markdown` print only data; notes such as "Rows 1-20 of 1,234" go to stderr. Piped tables
use plain `+---+` borders and no colors.

```powershell
pg-migrate show --server coolify --database shop --table users --format json | ConvertFrom-Json | Where-Object active
```

```bash
pg-migrate show --server coolify --database shop --table users --format csv --limit 1000 > users.csv
```

If accents or Arabic text look wrong after a pipe in PowerShell, run
`[Console]::OutputEncoding = [Text.Encoding]::UTF8` first.

## List databases

```powershell
pg-migrate databases
```

Pick a connection to see every database on that server: name, owner, encoding and size, plus the total.
Databases this login may not open are greyed out. From there you can download any of them, refresh the
list, or switch to another connection. `pg-migrate databases -y --server coolify` only prints the list.

## Download databases

```powershell
pg-migrate download
```

Pick a connection, then tick one or more databases in the list (space = tick, `a` = all). Each is saved,
structure and data from one snapshot, as `backups/<database>-<hash>/<database>.sql` plus `backup.json`,
the same format as the migration backup above. Restore one with `psql ... -f <file>`. Nothing on the
server changes. When several are downloaded, one that fails does not stop the others.

```powershell
pg-migrate download -y --server neon --database neondb --backup-dir D:\db-backups
pg-migrate download -y --server coolify --all
```

`--database` can be repeated, `--all` takes every database the login may open, and `--schema` /
`--exclude-schema` limit what is saved. `SOURCE_DATABASE_URL` works as a default.

## Connections

```powershell
pg-migrate connections
```

Add a connection to any local or remote server: fill in host, port, user, password, database and SSL
mode, or paste a `postgresql://` URL. It is tested right away and saved under a name of your choice
(in `~/.my-scripts/pg-migrate/connections.json`, password included). Every action lists the saved
connections, and `--source`, `--target` and `--server` accept their names. Picking one tests it;
saved ones can also be edited, renamed or removed here.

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
