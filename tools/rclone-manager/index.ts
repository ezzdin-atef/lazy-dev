#!/usr/bin/env node
import { Command } from 'commander';
import { registerBenchmark } from './lib/commands/benchmark.command.ts';
import { registerBrowse } from './lib/commands/browse.command.ts';
import { registerDoctor } from './lib/commands/doctor.command.ts';
import { registerDownload } from './lib/commands/download.command.ts';
import { registerHistory } from './lib/commands/history.command.ts';
import { registerProfile } from './lib/commands/profile.command.ts';
import { registerRemotes } from './lib/commands/remotes.command.ts';
import { registerSettings } from './lib/commands/settings.command.ts';
import { withContext } from './lib/commands/shared.ts';
import { registerUpload } from './lib/commands/upload.command.ts';
import { mainMenu } from './lib/ui/menus/main.menu.ts';
import { isInteractive } from './lib/ui/prompts/common.ts';
import { APP_VERSION } from './lib/version.ts';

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
