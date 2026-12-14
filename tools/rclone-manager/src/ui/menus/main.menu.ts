import type { AppContext } from '../../app/context.js';
import { isCancel } from '../../utils/errors.js';
import { downloadWorkflow, uploadWorkflow } from '../../workflows/transfer-workflows.js';
import { exploreRemote } from '../browsers/remote-explorer.js';
import { c, icon, out, printError } from '../components/theme.js';
import { choose, pause, Separator } from '../prompts/common.js';
import { pickRemote } from '../prompts/remote-picker.js';
import { historyMenu } from './history.menu.js';
import { presetsMenu } from './presets.menu.js';
import { profilesMenu } from './profiles.menu.js';
import { remotesMenu } from './remotes.menu.js';
import { settingsMenu } from './settings.menu.js';
import { testConnectionMenu } from './test.menu.js';
import { APP_VERSION } from '../../version.js';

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
    `  ${c.title('rclone-manager')} ${c.dim(`v${APP_VERSION}`)}  ${c.dim('·')}  rclone ${c.accent(ctx.features.version.raw)}  ${c.dim('·')}  ${remotes} remote${remotes === 1 ? '' : 's'}${profiles ? `  ${c.dim('·')}  ${profiles} profile${profiles === 1 ? '' : 's'}` : ''}`,
  );
  out.line(c.dim('  Transfers files with rclone. Arrows to move, Enter to choose, type to search, Ctrl+C to go back.'));
  out.line();
}

type MenuKey =
  'upload' | 'download' | 'browse' | 'remotes' | 'presets' | 'profiles' | 'history' | 'test' | 'settings' | 'exit';

export async function mainMenu(ctx: AppContext): Promise<void> {
  await printWelcome(ctx);
  let last: MenuKey = 'upload';
  for (;;) {
    let key: MenuKey;
    try {
      key = await choose<MenuKey>(
        'What would you like to do?',
        [
          { name: `${icon.upload} Upload files or folders`, value: 'upload' },
          { name: `${icon.download} Download files or folders`, value: 'download' },
          { name: `${icon.browse} Browse remote files`, value: 'browse' },
          { name: `${icon.profile} Saved transfer profiles`, value: 'profiles' },
          new Separator(),
          { name: `${icon.server}Manage remote servers`, value: 'remotes' },
          { name: `${icon.preset} Manage transfer presets`, value: 'presets' },
          { name: `${icon.history} Transfer history`, value: 'history' },
          { name: `${icon.test} Test connection & benchmark`, value: 'test' },
          { name: `${icon.settings}Settings`, value: 'settings' },
          new Separator(),
          { name: `${icon.exit} Exit`, value: 'exit' },
        ],
        { default: last },
      );
    } catch (err) {
      if (isCancel(err)) return; // Ctrl+C at the main menu exits
      throw err;
    }
    if (key === 'exit') return;
    last = key;
    try {
      switch (key) {
        case 'upload':
          await uploadWorkflow(ctx);
          await pause();
          break;
        case 'download':
          await downloadWorkflow(ctx);
          await pause();
          break;
        case 'browse':
          await exploreRemote(ctx, await pickRemote(ctx, { message: 'Browse which server?' }));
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
        printError(err);
        await pause().catch(() => undefined);
      }
    }
    out.line();
  }
}
