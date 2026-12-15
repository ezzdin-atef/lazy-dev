import type { Command } from 'commander';
import type { BenchDirection } from '../services/benchmark.service.ts';
import { benchmarkWorkflow, testConnectionMenu } from '../ui/menus/test.menu.ts';
import { requireInteractive } from '#shared/ui/prompts.ts';
import { AppError } from '#shared/errors.ts';
import { intList, withContext } from './shared.ts';

interface BenchOpts {
  remote?: string;
  size?: string;
  streams?: number[];
  direction?: string;
  dir?: string;
  yes?: boolean;
}

export function registerBenchmark(program: Command): void {
  program
    .command('benchmark')
    .description('Measure upload/download speed with different stream counts and recommend a preset')
    .option('-r, --remote <name>', 'remote to test')
    .option('--size <size>', 'test file size, e.g. 50M or 1G')
    .option('--streams <list>', 'stream counts to compare, e.g. 1,4,8', intList)
    .option('--direction <dir>', 'both | upload | download (default: both)')
    .option('--dir <path>', 'remote directory for the temporary test folder')
    .option('-y, --yes', 'use defaults for anything not given, no prompts')
    .addHelpText(
      'after',
      '\nExample:\n  rclone-manager benchmark -r "Web UAT" --size 100M --streams 1,4,8 --dir /tmp -y',
    )
    .action(
      withContext(async (ctx, opts: BenchOpts) => {
        const dirs: Record<string, BenchDirection[]> = {
          both: ['upload', 'download'],
          upload: ['upload'],
          download: ['download'],
        };
        const directions = opts.direction === undefined ? undefined : dirs[opts.direction];
        if (opts.direction !== undefined && !directions)
          throw new AppError('INVALID_INPUT', '--direction must be both, upload or download');
        const results = await benchmarkWorkflow(ctx, {
          remote: opts.remote,
          size: opts.size,
          streams: opts.streams,
          directions,
          dir: opts.dir,
          yes: opts.yes,
        });
        return results.every((r) => !r.error);
      }),
    );

  program
    .command('test [remote]')
    .description('Test the connection to a remote (server, login, directory access)')
    .action(
      withContext(async (ctx, remote?: string) => {
        requireInteractive('The connection test menu');
        await testConnectionMenu(ctx, remote);
      }),
    );
}
