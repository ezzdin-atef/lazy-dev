import { offerToSave, pickConnection } from '#shared/storage/pick-connection.ts';
import { ask, askYesNo } from '#shared/ui/prompts.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { AppError, isCancel } from '#shared/errors.ts';
import { savedServers } from '../saved-servers.ts';
import { checkLogin, describeServer, loginDatabase, parseDbUrl, type DbServer } from '../services/connection.ts';

const HINTS: Record<string, string> = {
  Source: 'the database to copy from, e.g. your Neon connection string',
  Target: 'the server to copy to, as a user that can create users and databases (e.g. postgres)',
};

/** Parse a URL and log in with it once. */
export async function openServer(url: string, label: string): Promise<DbServer> {
  const server = parseDbUrl(url, label);
  const name = describeServer(server, loginDatabase(server));
  await withSpinner(`Connecting to ${name}`, () => checkLogin(server));
  out.success(`${label}: ${c.bold(name)}`);
  return server;
}

function describeUrl(url: string): string {
  try {
    return describeServer(parseDbUrl(url, 'saved'));
  } catch {
    return 'not a valid URL';
  }
}

const askUrl = (label: string): Promise<string> =>
  ask(`${label} URL (postgresql://user:password@host:5432/database):`, { required: true });

/** Pick a saved server, the one from the environment, or enter a URL. Asks again until a login works. */
export async function askServer(label: 'Source' | 'Target', given?: string, otherSide?: DbServer): Promise<DbServer> {
  const saved = savedServers();
  out.heading(`${label}  ${c.dim(HINTS[label]!)}`);
  for (;;) {
    const picked = await pickConnection<{ url: string }, 'environment'>(saved, {
      message: `${label} connection:`,
      newLabel: 'Enter a connection URL',
      describe: ({ url }) => describeUrl(url),
      edit: async () => ({ url: await askUrl('New') }),
      isOtherSide: ({ url }) => otherSide !== undefined && describeUrl(url) === describeServer(otherSide),
      extra: given
        ? [{ name: `${icon.settings}From the environment  ${c.dim(describeUrl(given))}`, value: 'environment' }]
        : [],
    });
    const url =
      picked.kind === 'saved'
        ? picked.connection.settings.url
        : picked.kind === 'environment'
          ? given!
          : await askUrl(label);
    try {
      const server = await openServer(url, label);
      if (picked.kind === 'saved') saved.save(picked.connection.name, { url });
      else await offerToSave(saved, { url }, server.database || server.host);
      return server;
    } catch (err) {
      if (isCancel(err)) throw err;
      out.fail(err instanceof Error ? err.message : String(err));
      if (err instanceof AppError && err.hint) out.info(err.hint);
      if (!(await askYesNo('Try again or choose another connection?', true)))
        throw new AppError('CANCELLED', 'Cancelled');
    }
  }
}

export async function askProjectName(suggestion?: string): Promise<string> {
  return ask('Project name (names the backup folder):', {
    required: true,
    ...(suggestion ? { default: suggestion } : {}),
    validate: (v) => /[a-z0-9]/i.test(v) || 'Use at least one letter or digit.',
  });
}
