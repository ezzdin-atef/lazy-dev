#!/usr/bin/env node
import { Command } from 'commander';
import { registerBenchmark } from './commands/benchmark.command.js';
import { registerBrowse } from './commands/browse.command.js';
import { registerDoctor } from './commands/doctor.command.js';
import { registerDownload } from './commands/download.command.js';
import { registerHistory } from './commands/history.command.js';
import { registerProfile } from './commands/profile.command.js';
import { registerRemotes } from './commands/remotes.command.js';
import { registerSettings } from './commands/settings.command.js';
import { withContext } from './commands/shared.js';
import { registerUpload } from './commands/upload.command.js';
import { mainMenu } from './ui/menus/main.menu.js';
import { isInteractive } from './ui/prompts/common.js';
import { APP_VERSION } from './version.js';

const program = new Command('rclone-manager')
  .version(APP_VERSION, '-v, --version')
  .description('Interactive rclone transfer manager. Run without arguments for the menu.')
  .showHelpAfterError('(add --help for usage)')
  .action(
    withContext(async (ctx) => {
      if (!isInteractive()) {
        program.outputHelp();
        return;
      }
      await mainMenu(ctx);
    }),
  );

registerUpload(program);
registerDownload(program);
registerRemotes(program);
registerBrowse(program);
registerHistory(program);
registerBenchmark(program);
registerSettings(program);
registerProfile(program);
registerDoctor(program);

// Make sure the cursor is visible again whatever happens.
process.on('exit', () => {
  if (process.stdout.isTTY) process.stdout.write('\x1b[?25h');
});

await program.parseAsync(process.argv);
