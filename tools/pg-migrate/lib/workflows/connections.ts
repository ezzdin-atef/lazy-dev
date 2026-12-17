import { EXIT } from '#shared/cli/program.ts';
import { isCancel } from '#shared/errors.ts';
import { pickConnection } from '#shared/storage/pick-connection.ts';
import { ask, askYesNo, requireInteractive } from '#shared/ui/prompts.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { askConnectionUrl, openServer } from '../prompts/server.prompt.ts';
import { savedServers } from '../saved-servers.ts';
import { describeServer, parseDbUrl } from '../services/connection.ts';

const describeUrl = (url: string): string => {
  try {
    return describeServer(parseDbUrl(url, 'saved'));
  } catch {
    return 'not a valid URL';
  }
};

/** Add, test, edit and remove saved connections to local or remote servers. */
export async function connectionsWorkflow(): Promise<number> {
  requireInteractive('Managing connections');
  const saved = savedServers();
  out.heading(`Connections  ${c.dim('saved on this computer, used by every PostgreSQL action')}`);
  for (;;) {
    const picked = await pickConnection<{ url: string }, 'done'>(saved, {
      message: 'Pick one to test it, or add a new one:',
      newLabel: 'Add a connection',
      describe: ({ url }) => describeUrl(url),
      edit: async ({ url }) => ({ url: await askConnectionUrl('New', url) }),
      extra: [{ name: `${icon.back} Done`, value: 'done' }],
    });
    if (picked.kind === 'done') return EXIT.ok;
    if (picked.kind === 'saved') {
      await test(picked.connection.settings.url);
      continue;
    }
    await addConnection();
  }
}

async function addConnection(): Promise<void> {
  const saved = savedServers();
  for (;;) {
    const url = await askConnectionUrl('Connection');
    if (await test(url)) {
      const server = parseDbUrl(url, 'Connection');
      for (;;) {
        const name = await ask('Name for this connection:', {
          required: true,
          default: server.database || server.host,
        });
        if (saved.find(name) && !(await askYesNo(`"${name}" already exists. Replace it?`, false))) continue;
        saved.save(name, { url });
        out.success(`Saved "${name}" ${c.dim(`with its password in ${saved.file}`)}`);
        return;
      }
    }
    if (!(await askYesNo('Change the settings and try again?', true))) return;
  }
}

/** Log in once. Returns false, after saying why, when that fails. */
async function test(url: string): Promise<boolean> {
  try {
    await openServer(url, 'Connection');
    return true;
  } catch (err) {
    if (isCancel(err)) throw err;
    out.fail(err instanceof Error ? err.message : String(err));
    return false;
  }
}
