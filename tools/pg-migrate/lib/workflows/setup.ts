import { usageError } from '#shared/cli/options.ts';
import { isInteractive } from '#shared/ui/prompts.ts';
import { out } from '#shared/ui/theme.ts';
import { withEnvironment, type MigrateOptions } from '../options.ts';
import { askProjectName, askServer, openServer } from '../prompts/server.prompt.ts';
import { askTarget } from '../prompts/target.prompt.ts';
import { resolveServerUrl } from '../saved-servers.ts';
import { isSameDatabase, type DbServer } from '../services/connection.ts';

/** Who copies what to where. Every login in here has been checked. */
export interface MigrationSetup {
  /** Undefined without a backup. */
  project: string | undefined;
  source: DbServer;
  /** The target login that may create users and databases. */
  admin: DbServer;
  /** The user and database that receive the data. */
  target: DbServer;
  resetPassword: boolean;
  /** What happens on the target, for the summary. */
  actions: string[];
}

export async function prepareSetup(options: MigrateOptions, interactive: boolean): Promise<MigrationSetup> {
  const setup = interactive ? await setupFromQuestions(options) : await setupFromOptions(withEnvironment(options));
  if (!setup.source.database) throw usageError('The source URL has no database name');
  if (isSameDatabase(setup.source, setup.target)) throw usageError('Source and target are the same database');
  return setup;
}

async function setupFromQuestions(options: MigrateOptions): Promise<MigrationSetup> {
  const known = withEnvironment(options);
  // A server on the command line is a clear choice; one in the environment is only an offer.
  const source = options.source
    ? await openServer(resolveServerUrl(options.source), 'Source')
    : await askServer('Source', known.source);
  const admin = options.target
    ? await openServer(resolveServerUrl(options.target), 'Target')
    : await askServer('Target', known.target, source);
  const choice = await askTarget(admin, known);
  const project = options.skipBackup
    ? undefined
    : (options.project ?? (await askProjectName(known.project ?? source.database)));
  return { project, source, admin, ...choice };
}

async function setupFromOptions(options: MigrateOptions): Promise<MigrationSetup> {
  const source = await serverFromOption(options.source, 'Source', '--source', 'SOURCE_DATABASE_URL');
  const admin = await serverFromOption(options.target, 'Target', '--target', 'TARGET_DATABASE_URL');
  let project: string | undefined;
  if (!options.skipBackup) {
    project = options.project ?? source.database;
    if (!options.project) out.info(`No project name given (--project), using "${project}"`);
  }
  const user = options.user ?? admin.user;
  const target: DbServer = {
    ...admin,
    user,
    // The password in the URL belongs to the admin user only.
    password: options.password ?? (user === admin.user ? admin.password : undefined),
    database: options.database ?? admin.database,
  };
  return {
    project,
    source,
    admin,
    target,
    resetPassword: options.resetPassword ?? false,
    actions: [`user "${target.user}" and database "${target.database}" (created if missing)`],
  };
}

async function serverFromOption(
  value: string | undefined,
  label: 'Source' | 'Target',
  flag: string,
  envName: string,
): Promise<DbServer> {
  if (value) return openServer(resolveServerUrl(value), label);
  if (isInteractive()) return askServer(label);
  throw usageError(`No ${label.toLowerCase()} database`, `Pass ${flag} <url or saved name>, or set ${envName}.`);
}
