import { usageError } from '#shared/cli/options.ts';
import { EXIT } from '#shared/cli/program.ts';
import { choose, isInteractive, Separator } from '#shared/ui/prompts.ts';
import { makeTable } from '#shared/ui/table.ts';
import { c, out } from '#shared/ui/theme.ts';
import { formatBytes, pluralize } from '#shared/utils/format.ts';
import { askServer, openServer } from '../prompts/server.prompt.ts';
import { resolveServerUrl } from '../saved-servers.ts';
import type { DbServer } from '../services/connection.ts';
import { listDatabases, type DatabaseInfo } from '../services/databases.ts';
import { browseServer } from './browse.ts';
import { pickDatabases, saveDatabases } from './download.ts';

export interface DatabasesOptions {
  server?: string;
  backupDir: string;
  /** Only print the list. */
  yes?: boolean;
}

/** Show the databases of a connection, and download any of them. */
export async function databasesWorkflow(
  options: DatabasesOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const interactive = !options.yes && isInteractive();
  let server = await openConnection(options.server, interactive, env.SOURCE_DATABASE_URL);
  let databases = await listDatabases(server);
  printDatabases(server, databases);
  if (!interactive) return EXIT.ok;

  for (;;) {
    const next = await choose('What next?', [
      { name: '🧭 Look inside a database (tables and rows)', value: 'browse' as const },
      { name: '📥 Download databases', value: 'download' as const },
      { name: '🔄 Refresh the list', value: 'refresh' as const },
      { name: '🔌 Another connection', value: 'other' as const },
      new Separator(),
      { name: '🚪 Done', value: 'done' as const },
    ]);
    if (next === 'done') return EXIT.ok;
    if (next === 'other') server = await askServer('Connection');
    if (next === 'browse') await browseServer(server);
    if (next === 'download') {
      const picked = await pickDatabases(server, databases);
      await saveDatabases(server, picked, { backupDir: options.backupDir }, true);
    }
    databases = await listDatabases(server);
    printDatabases(server, databases);
  }
}

async function openConnection(given: string | undefined, interactive: boolean, fromEnv: string | undefined) {
  if (given) return openServer(resolveServerUrl(given), 'Connection');
  if (interactive) return askServer('Connection', fromEnv);
  if (fromEnv) return openServer(fromEnv, 'Connection');
  throw usageError('No server', 'Pass --server <url or saved name>, or set SOURCE_DATABASE_URL.');
}

function printDatabases(server: DbServer, databases: DatabaseInfo[]): void {
  const table = makeTable(['Database', 'Owner', 'Encoding', 'Size']);
  for (const d of databases) {
    const encoding = d.encoding === 'UTF8' ? d.encoding : c.warn(d.encoding);
    table.push([d.canConnect ? d.name : c.dim(d.name), d.owner, encoding, d.size ?? c.dim('no access')]);
  }
  const total = formatBytes(databases.reduce((sum, d) => sum + d.bytes, 0));
  out.heading(`Databases on ${server.user}@${server.host}:${server.port}`);
  out.line(table.toString());
  out.line(c.dim(`${pluralize(databases.length, 'database')}, ${total} in all`));
}
