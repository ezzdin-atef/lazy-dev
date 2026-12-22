import { Option, type Command } from 'commander';
import { collect, wholeNumber } from '#shared/cli/options.ts';
import { createProgram, runAction } from '#shared/cli/program.ts';
import { choose, isInteractive, Separator } from '#shared/ui/prompts.ts';
import { out } from '#shared/ui/theme.ts';
import type { MigrateOptions } from './options.ts';
import { browseWorkflow, type BrowseOptions } from './workflows/browse.ts';
import { connectionsWorkflow } from './workflows/connections.ts';
import { createWorkflow, type CreateOptions } from './workflows/create.ts';
import { databasesWorkflow, type DatabasesOptions } from './workflows/databases.ts';
import { downloadWorkflow, type DownloadOptions } from './workflows/download.ts';
import { migrateWorkflow } from './workflows/migrate.ts';
import { FORMATS, showWorkflow, type ShowOptions } from './workflows/show.ts';

const EXAMPLES = `
Run without options to pick an action from a menu.

--source, --target and --server accept a postgresql:// URL or the name of a saved connection.
The target login must be able to create users and databases (e.g. the postgres user).

Examples:
  pg-migrate --source neon --target coolify
  pg-migrate -y --project my-app --source neon --target coolify --user app --password secret --database app
  pg-migrate create --server coolify
  pg-migrate databases --server coolify
  pg-migrate browse --server coolify --database shop
  pg-migrate show --server coolify --database shop --table users
  pg-migrate download --server neon --database neondb
  pg-migrate download -y --server coolify --all
  pg-migrate connections`;

/** What each action does. Tests replace them. */
export interface Workflows {
  migrate: (options: MigrateOptions) => Promise<number>;
  create: (options: CreateOptions) => Promise<number>;
  download: (options: DownloadOptions) => Promise<number>;
  databases: (options: DatabasesOptions) => Promise<number>;
  browse: (options: BrowseOptions) => Promise<number>;
  show: (options: ShowOptions) => Promise<number>;
  connections: () => Promise<number>;
}

const DEFAULT_WORKFLOWS: Workflows = {
  migrate: migrateWorkflow,
  create: createWorkflow,
  download: downloadWorkflow,
  databases: databasesWorkflow,
  browse: browseWorkflow,
  show: showWorkflow,
  connections: connectionsWorkflow,
};

export function createMigrateProgram(workflows: Partial<Workflows> = {}): Command {
  const run = { ...DEFAULT_WORKFLOWS, ...workflows };
  const program = createProgram(
    'pg-migrate',
    'PostgreSQL chores: clone a database to another server, create a database and user, or download a backup.',
  )
    // Options after a subcommand name belong to that subcommand.
    .enablePositionalOptions()
    .optionsGroup('What to migrate:')
    .option('--project <name>', 'names the backup folder: backups/<project>-<id> (env: PROJECT_NAME)')
    .option('--source <url|name>', 'database to copy from (env: SOURCE_DATABASE_URL)')
    .option('--target <url|name>', 'server to copy to (env: TARGET_DATABASE_URL)')
    .option('--schema <name>', 'only this schema (repeatable)', collect)
    .option('--exclude-schema <name>', 'skip this schema (repeatable)', collect)
    .option('--schema-only', 'create the structure, copy no data (the backup still has the data)')
    .optionsGroup('Target user and database, created if missing (with -y):')
    .option('--user <name>', 'owner of the migrated database (env: TARGET_DB_USER)')
    .option('--password <password>', 'its password (env: TARGET_DB_PASSWORD)')
    .option('--database <name>', 'database to copy into (env: TARGET_DB_NAME)')
    .option('--reset-password', 'give an existing user the password from --password')
    .option('--locale <name>', 'locale of a new database, e.g. C.UTF-8')
    .option('--clean', 'drop and recreate the migrated schemas when the target is not empty')
    .optionsGroup('Backup and speed:')
    .option('--backup-dir <folder>', 'parent folder for backups', 'backups')
    .option('--skip-backup', 'do not back up the source first')
    .option('--skip-verify', 'do not compare row counts at the end')
    .option('-j, --jobs <n>', 'tables copied at the same time', wholeNumber(1, 64), 4)
    .optionsGroup('Other:')
    .option('-y, --yes', 'no questions, except for a missing value when run in a terminal')
    .addHelpText('after', EXAMPLES)
    .action((options: MigrateOptions, command: Command) =>
      runAction(() => (!givenOnCommandLine(command) && isInteractive() ? menu(run, options) : run.migrate(options))),
    );

  program
    .command('create')
    .description('Create a UTF8 database and a user with a password, and give the user that database.')
    .option('--server <url|name>', 'a login that can create users and databases (env: TARGET_DATABASE_URL)')
    .option('--database <name>', 'the new database (env: TARGET_DB_NAME)')
    .option('--user <name>', 'the new user (env: TARGET_DB_USER)')
    .option('--password <password>', 'its password (env: TARGET_DB_PASSWORD)')
    .option('--reset-password', 'give an existing user the password from --password')
    .option('--locale <name>', 'locale of a new database, e.g. C.UTF-8')
    .option('-y, --yes', 'no questions')
    .action((options: CreateOptions) => runAction(() => run.create(options)));

  program
    .command('download')
    .description('Save one, several or all databases (structure and data) to this computer as plain SQL files.')
    .option('--server <url|name>', 'the server, and maybe the database, to download from (env: SOURCE_DATABASE_URL)')
    .option('--database <name>', 'which database, if not the one in the URL (repeatable)', collect)
    .option('--all', 'every database this login may connect to')
    .option('--schema <name>', 'only this schema (repeatable)', collect)
    .option('--exclude-schema <name>', 'skip this schema (repeatable)', collect)
    .option('--backup-dir <folder>', 'parent folder: backups/<database>-<id>', 'backups')
    .option('-y, --yes', 'no questions')
    .action((options: DownloadOptions) => runAction(() => run.download(options)));

  program
    .command('databases')
    .description('List the databases of a connection (owner, encoding, size), and download any of them.')
    .option('--server <url|name>', 'the server to look at (env: SOURCE_DATABASE_URL)')
    .option('--backup-dir <folder>', 'parent folder for downloads: backups/<database>-<id>', 'backups')
    .option('-y, --yes', 'only print the list')
    .action((options: DatabasesOptions) => runAction(() => run.databases(options)));

  program
    .command('browse')
    .description('Database navigator: walk databases, schemas and tables, and read rows. Changes nothing.')
    .option('--server <url|name>', 'the server to open')
    .option('--database <name>', 'start inside this database')
    .action((options: BrowseOptions) => runAction(() => run.browse(options)));

  program
    .command('show')
    .description('Print the tables of a database, or the rows of one table. Asks nothing and changes nothing.')
    .option('--server <url|name>', 'the server to read (env: SOURCE_DATABASE_URL)')
    .option('--database <name>', 'which database, if not the one in the URL')
    .option('--table <name>', 'print the rows of this table: name or schema.name')
    .option('--structure', 'print the columns, indexes and constraints of --table instead')
    .optionsGroup('Which rows:')
    .option('--columns <names...>', 'only these columns, e.g. id,email')
    .option('--where <condition>', `a SQL condition, e.g. "email like '%@gmail.com'"`)
    .option('--sort <column>', 'sort by this column (default: the primary key)')
    .option('--desc', 'highest or newest first')
    .option('--limit <n>', 'rows per page', wholeNumber(1, 1_000_000), 20)
    .option('--page <n>', 'which page', wholeNumber(1, 1_000_000), 1)
    .optionsGroup('Output:')
    .addOption(new Option('--format <format>', 'how to print it').choices(FORMATS).default('table'))
    .option('--width <n>', 'fit tables in this many characters (default: the terminal)', wholeNumber(20, 10_000))
    .action((options: ShowOptions) => runAction(() => run.show(options)));

  program
    .command('connections')
    .description('Add, test, edit or remove saved connections to local or remote servers.')
    .action(() => runAction(() => run.connections()));

  return program;
}

/** True when any option was typed, so the user knows what they want. */
const givenOnCommandLine = (command: Command): boolean =>
  command.options.some((option) => command.getOptionValueSource(option.attributeName()) === 'cli');

type Action = Exclude<keyof Workflows, 'show'> | 'exit';

async function menu(run: Workflows, options: MigrateOptions): Promise<number> {
  out.heading('PostgreSQL');
  let last: Action | undefined;
  for (;;) {
    const picked = await choose<Action>(
      'What do you want to do?',
      [
        { name: '🔁 Clone a database to another server', value: 'migrate' },
        { name: '🆕 Create a database and user', value: 'create' },
        { name: '🧭 Database navigator (tables and rows)', value: 'browse' },
        { name: '📋 List databases of a connection', value: 'databases' },
        { name: '📥 Download databases to this computer', value: 'download' },
        { name: '🔌 Connections (add a remote server)', value: 'connections' },
        new Separator(),
        { name: '🚪 Exit', value: 'exit' },
      ],
      last ? { default: last } : {},
    );
    last = picked;
    switch (picked) {
      case 'exit':
        return 0;
      case 'migrate':
        return run.migrate(options);
      case 'create':
        return run.create({});
      case 'download':
        return run.download({ backupDir: options.backupDir });
      case 'databases':
        return run.databases({ backupDir: options.backupDir });
      case 'browse':
        return run.browse({});
      case 'connections':
        await run.connections();
        out.line();
    }
  }
}
