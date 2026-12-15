import type { Command } from 'commander';
import { collect, wholeNumber } from '#shared/cli/options.ts';
import { createProgram, runAction } from '#shared/cli/program.ts';
import { addConnectionOptions } from '#shared/s3/connection.ts';
import { SOURCE, TARGET } from './connection-sides.ts';
import { transferWorkflow, type TransferOptions } from './transfer-workflow.ts';

const EXAMPLES = `
Run without options to pick everything from menus.

Files keep their path below the source folder: from "db/" to "backup/",
db/2026/x.sql becomes backup/2026/x.sql.

Patterns for --include and --exclude:
  logs/          a folder
  *.gz           file names
  db/**/*.sql    a path (* stays inside a folder, ** crosses folders)
  2026-12        any path containing the text

Examples:
  s3-transfer --from-connection spaces --to-connection r2 --dry-run -y
  s3-transfer --from-connection spaces --to-connection r2 --exclude logs/ -y`;

export function createTransferProgram(run: (options: TransferOptions) => Promise<number> = transferWorkflow): Command {
  const program = createProgram(
    's3-transfer',
    'Copy or move files between two S3-compatible buckets, also across providers. Nothing is stored on this computer.',
  )
    .option('--include <pattern>', 'only matching files (repeatable), see below', collect)
    .option('--exclude <pattern>', 'skip matching files (repeatable)', collect)
    .option('--move', 'delete each file from the source after its copy is verified')
    .option('--overwrite', 'copy files again that are already on the target with the same size')
    .option('-n, --dry-run', 'show what would be copied, change nothing')
    .option('-j, --jobs <n>', 'files at the same time', wholeNumber(1, 32), 4)
    .option('-y, --yes', 'ask nothing, use the options and environment only');
  addConnectionOptions(program, SOURCE);
  addConnectionOptions(program, TARGET);
  return program.addHelpText('after', EXAMPLES).action((options: TransferOptions) => runAction(() => run(options)));
}
