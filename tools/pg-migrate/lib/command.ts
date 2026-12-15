import type { Command } from 'commander';
import { collect, wholeNumber } from '#shared/cli/options.ts';
import { createProgram, runAction } from '#shared/cli/program.ts';
import type { MigrateOptions } from './options.ts';
import { migrateWorkflow } from './workflows/migrate.ts';

const EXAMPLES = `
Run without options to pick everything from menus.

--source and --target accept a postgresql:// URL or the name of a saved connection.
The target login must be able to create users and databases (e.g. the postgres user).

Examples:
  pg-migrate --source neon --target coolify
  pg-migrate -y --project my-app --source neon --target coolify --user app --password secret --database app`;

export function createMigrateProgram(run: (options: MigrateOptions) => Promise<number> = migrateWorkflow): Command {
  return createProgram('pg-migrate', 'Back up a PostgreSQL database and clone it (schema + data) to another server.')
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
    .action((options: MigrateOptions) => runAction(() => run(options)));
}
