import type { AppContext } from '../../app/context.ts';
import { isCancel } from '#shared/errors.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { reportError } from '../../app/report-error.ts';
import { choose, pause, Separator, type Choice } from '#shared/ui/prompts.ts';
import { createRemoteInteractive } from '../prompts/remote-form.ts';
import { remoteDescription, statusBadge } from '../prompts/remote-picker.ts';
import { historyMenu } from './history.menu.ts';
import { presetsMenu } from './presets.menu.ts';
import { describeProfile, profilesMenu, runProfile } from './profiles.menu.ts';
import { remoteActions, remotesMenu } from './remotes.menu.ts';
import { settingsMenu } from './settings.menu.ts';
import { testConnectionMenu } from './test.menu.ts';
import { VERSION } from '#shared/version.ts';

export async function printWelcome(ctx: AppContext): Promise<void> {
  let remotes = 0;
  try {
    remotes = Object.keys(await ctx.remotes.dump()).length;
  } catch {
    /* shown as 0 */
  }
  const profiles = ctx.profiles.list().length;
  out.line();
  out.line(
    `  ${c.title('rclone-manager')} ${c.dim(`v${VERSION}`)}  ${c.dim('·')}  rclone ${c.accent(ctx.features.version.raw)}  ${c.dim('·')}  ${remotes} remote${remotes === 1 ? '' : 's'}${profiles ? `  ${c.dim('·')}  ${profiles} profile${profiles === 1 ? '' : 's'}` : ''}`,
  );
  out.line(c.dim('  Transfers files with rclone. Arrows to move, Enter to choose, type to search, Ctrl+C to go back.'));
  out.line();
}

type MenuKey =
  | `run:${string}`
  | `open:${string}`
  | 'connect'
  | 'remotes'
  | 'presets'
  | 'profiles'
  | 'history'
  | 'test'
  | 'settings'
  | 'exit';

export async function mainMenu(ctx: AppContext): Promise<void> {
  await printWelcome(ctx);
  // Start on the most useful entry: repeat the latest saved transfer, else the default connection.
  const latest = ctx.profiles.recent(1)[0];
  const def = ctx.settings.get().defaultRemote;
  let last: MenuKey | undefined = latest ? `run:${latest.id}` : def ? `open:${def}` : undefined;
  for (;;) {
    let key: MenuKey;
    const saved: Array<Choice<MenuKey>> = ctx.profiles.recent(5).map((p) => ({
      name: `${c.ok('▶')}  ${c.bold(p.name)}  ${c.dim(`${p.spec.direction} · ${p.spec.remote}`)}`,
      value: `run:${p.id}`,
      description: describeProfile(p),
    }));
    const remotes = await ctx.remotes.list();
    const connections: Array<Choice<MenuKey>> = remotes.map((r) => ({
      name: `${statusBadge(ctx, r.name)}  ${c.bold(r.name)}  ${c.dim(remoteDescription(r))}`,
      value: `open:${r.name}`,
      description: `Upload, download, browse${r.nextcloud ? ', share' : ''}`,
    }));
    try {
      key = await choose<MenuKey>(
        'Pick a connection or an action',
        [
          ...(saved.length ? [...saved, new Separator()] : []),
          ...connections,
          { name: `${icon.plus} Connect a new server (Nextcloud or SFTP)`, value: 'connect' },
          new Separator(),
          { name: `${icon.profile} Saved transfers (create, edit, delete)`, value: 'profiles' },
          { name: `${icon.server}Manage remote servers`, value: 'remotes' },
          { name: `${icon.preset} Manage transfer presets`, value: 'presets' },
          { name: `${icon.history} Transfer history`, value: 'history' },
          { name: `${icon.test} Test connection & benchmark`, value: 'test' },
          { name: `${icon.settings}Settings`, value: 'settings' },
          new Separator(),
          { name: `${icon.exit} Exit`, value: 'exit' },
        ],
        last ? { default: last } : {},
      );
    } catch (err) {
      if (isCancel(err)) return; // Ctrl+C at the main menu exits
      throw err;
    }
    if (key === 'exit') return;
    last = key;
    try {
      if (key.startsWith('run:')) {
        await runProfile(ctx, ctx.profiles.require(key.slice(4)));
        await pause();
      }
      if (key.startsWith('open:')) await remoteActions(ctx, key.slice(5));
      switch (key) {
        case 'connect':
          last = `open:${await createRemoteInteractive(ctx)}`;
          await remoteActions(ctx, last.slice(5));
          break;
        case 'profiles':
          await profilesMenu(ctx);
          break;
        case 'remotes':
          await remotesMenu(ctx);
          break;
        case 'presets':
          await presetsMenu(ctx);
          break;
        case 'history':
          await historyMenu(ctx);
          break;
        case 'test':
          await testConnectionMenu(ctx);
          await pause();
          break;
        case 'settings':
          await settingsMenu(ctx);
          break;
      }
    } catch (err) {
      // Error boundary: report and come back to the menu.
      if (isCancel(err)) out.line(c.dim('  Cancelled — back to the main menu.'));
      else {
        reportError(err);
        await pause().catch(() => undefined);
      }
    }
    out.line();
  }
}
