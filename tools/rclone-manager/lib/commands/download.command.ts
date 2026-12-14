import type { Command } from 'commander';
import { downloadWorkflow, type TransferCliOptions } from '../workflows/transfer-workflows.ts';
import { addTransferOptions, withContext } from './shared.ts';

export function registerDownload(program: Command): void {
  addTransferOptions(
    program
      .command('download')
      .description('Download files or folders from a remote (prompts for anything not given)')
      .addHelpText(
        'after',
        `
Examples:
  rclone-manager download
  rclone-manager download --remote "WNH UAT" --source /var/log/app/ --destination ./logs
  rclone-manager download -r prod -s backups/db.sql.gz -d C:\\backups -p "High Performance" -y`,
      ),
  ).action(
    withContext(async (ctx, opts: TransferCliOptions) => {
      const res = await downloadWorkflow(ctx, opts);
      return res === null || res.status === 'success';
    }),
  );
}
