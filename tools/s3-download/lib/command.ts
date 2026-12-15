import type { Command } from 'commander';
import { wholeNumber } from '#shared/cli/options.ts';
import { createProgram, runAction } from '#shared/cli/program.ts';
import { addConnectionOptions } from '#shared/s3/connection.ts';
import { SIDE } from './connection-side.ts';
import { downloadWorkflow, type DownloadOptions } from './download-workflow.ts';

const EXAMPLES = `
Run without options to pick everything from menus.

Files for --select:
  all            every file (default with -y)
  latest         the newest file (latest:3 = the newest three)
  *.sql.gz       names matching a pattern; plain text matches any part of the path
  3 or 1,4-7     numbers from --list

Examples:
  s3-download --connection backups --select latest --out restore -y
  s3-download --bucket my-backups/db --list`;

export function createDownloadProgram(run: (options: DownloadOptions) => Promise<number> = downloadWorkflow): Command {
  const program = createProgram(
    's3-download',
    'Download files from any S3-compatible bucket (AWS, DigitalOcean Spaces, R2, MinIO, B2, Wasabi, ...).',
  )
    .option('-o, --out <folder>', 'folder to download into, created if missing (env: S3_DOWNLOAD_DIR)')
    .option('-s, --select <files>', 'which files, see below')
    .option('-l, --list', 'only list the files')
    .option('--overwrite', 'download files again that are already there with the same size')
    .option('-j, --jobs <n>', 'files at the same time', wholeNumber(1, 32), 4)
    .option('-y, --yes', 'ask nothing, use the options and environment only');
  return addConnectionOptions(program, SIDE)
    .addHelpText('after', EXAMPLES)
    .action((options: DownloadOptions) => runAction(() => run(options)));
}
