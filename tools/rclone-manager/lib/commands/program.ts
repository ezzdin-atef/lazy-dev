import type { Command } from 'commander';
import { createProgram } from '#shared/cli/program.ts';
import { isInteractive } from '#shared/ui/prompts.ts';
import { mainMenu } from '../ui/menus/main.menu.ts';
import { registerBenchmark } from './benchmark.command.ts';
import { registerBrowse } from './browse.command.ts';
import { registerConnect } from './connect.command.ts';
import { registerDoctor } from './doctor.command.ts';
import { registerDownload } from './download.command.ts';
import { registerFiles } from './files.command.ts';
import { registerHistory } from './history.command.ts';
import { registerProfile } from './profile.command.ts';
import { registerRemotes } from './remotes.command.ts';
import { registerSettings } from './settings.command.ts';
import { registerShare } from './share.command.ts';
import { withContext } from './shared.ts';
import { registerUpload } from './upload.command.ts';

/** The commands as they are grouped in --help. Add a new one here. */
const COMMAND_GROUPS: Array<[title: string, register: Array<(program: Command) => void>]> = [
  ['Transfer files:', [registerUpload, registerDownload, registerProfile, registerHistory]],
  ['Work on a server:', [registerBrowse, registerFiles, registerShare]],
  ['Connections:', [registerConnect, registerRemotes, registerBenchmark]],
  ['This tool:', [registerSettings, registerDoctor]],
];

export function createManagerProgram(hasArguments: boolean): Command {
  const program = createProgram(
    'rclone-manager',
    'Move files to and from SFTP servers and Nextcloud. Run without arguments for the menu.',
  );
  // Only without arguments: a program with an action of its own does not suggest "upload" for "uplod".
  if (!hasArguments) {
    program.action(
      withContext(async (ctx) => {
        if (isInteractive()) await mainMenu(ctx);
        else program.outputHelp();
      }),
    );
  }
  for (const [title, commands] of COMMAND_GROUPS) {
    program.commandsGroup(title);
    for (const register of commands) register(program);
  }
  return program;
}
