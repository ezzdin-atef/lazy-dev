import type { Command } from 'commander';
import { describeProfile, profilesMenu, runProfile } from '../ui/menus/profiles.menu.js';
import { isInteractive } from '../ui/prompts/common.js';
import { c, out } from '../ui/components/theme.js';
import { AppError } from '../utils/errors.js';
import { withBase, withContext } from './shared.js';

export function registerProfile(program: Command): void {
  const profile = program
    .command('profile')
    .alias('profiles')
    .description('Saved transfer profiles. Interactive without a subcommand')
    .action(
      withContext(async (ctx) => {
        if (isInteractive()) return profilesMenu(ctx);
        for (const p of ctx.profiles.list()) out.line(describeProfile(p));
      }),
    );

  profile
    .command('list')
    .description('List saved profiles')
    .option('--json', 'machine-readable output')
    .action(
      withBase(async (ctx, opts: { json?: boolean }) => {
        const list = ctx.profiles.list();
        if (opts.json) out.line(JSON.stringify(list, null, 2));
        else if (!list.length) out.line(c.dim('No profiles yet.'));
        else for (const p of list) out.line(`${describeProfile(p)}\n`);
      }),
    );

  profile
    .command('run <name>')
    .description('Run a saved profile, e.g. profile run "Deploy WNH UAT"')
    .option('-y, --yes', 'skip the review screen')
    .option('-n, --dry-run', 'only show what would be transferred')
    .action(
      withContext(async (ctx, name: string, opts: { yes?: boolean; dryRun?: boolean }) => {
        const p = ctx.profiles.require(name);
        const run = opts.dryRun ? { ...p, spec: { ...p.spec, options: { ...p.spec.options, dryRun: true } } } : p;
        return runProfile(ctx, run, { yes: opts.yes });
      }),
    );

  profile
    .command('show <name>')
    .description('Show a profile')
    .action(
      withBase(async (ctx, name: string) => {
        out.line(describeProfile(ctx.profiles.require(name)));
      }),
    );

  profile
    .command('delete <name>')
    .description('Delete a profile (no files are touched)')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(
      withBase(async (ctx, name: string, opts: { yes?: boolean }) => {
        const p = ctx.profiles.require(name);
        if (!opts.yes) {
          if (!isInteractive()) throw new AppError('NOT_INTERACTIVE', 'Refusing to delete without --yes');
          const { confirm } = await import('@inquirer/prompts');
          if (!(await confirm({ message: `Delete profile "${p.name}"?`, default: false }))) return;
        }
        ctx.profiles.delete(p.id);
        out.success(`Deleted profile "${p.name}".`);
      }),
    );
}
