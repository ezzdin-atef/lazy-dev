import type { Command } from 'commander';
import { presetsMenu, presetsTable } from '../ui/menus/presets.menu.ts';
import { settingsMenu, settingsSummary } from '../ui/menus/settings.menu.ts';
import { isInteractive } from '../ui/prompts/common.ts';
import { out } from '../ui/components/theme.ts';
import { withContext } from './shared.ts';

export function registerSettings(program: Command): void {
  const settings = program
    .command('settings')
    .description('View and change preferences. Interactive without a subcommand')
    .action(
      withContext(async (ctx) => {
        if (isInteractive()) return settingsMenu(ctx);
        out.line(settingsSummary(ctx));
      }),
    );
  settings
    .command('show')
    .description('Print current settings')
    .action(withContext(async (ctx) => out.line(settingsSummary(ctx))));
  settings
    .command('path')
    .description('Print where settings, profiles, history and logs are stored')
    .action(
      withContext(async (ctx) => {
        out.line(`config: ${ctx.paths.config}`);
        out.line(`data:   ${ctx.paths.data}`);
        out.line(`logs:   ${ctx.paths.logs}`);
      }),
    );

  program
    .command('presets')
    .description('List or manage transfer presets')
    .action(
      withContext(async (ctx) => {
        if (isInteractive()) return presetsMenu(ctx);
        out.line(presetsTable(ctx));
      }),
    );
}
