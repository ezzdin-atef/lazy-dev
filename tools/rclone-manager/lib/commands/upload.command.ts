import type { Command } from 'commander';
import { uploadWorkflow, type TransferCliOptions } from '../workflows/transfer-workflows.ts';
import { addTransferOptions, withContext } from './shared.ts';

export function registerUpload(program: Command): void {
  addTransferOptions(
    program
      .command('upload')
      .description('Upload local files or folders to a remote (prompts for anything not given)')
      .addHelpText(
        'after',
        `
Examples:
  rclone-manager upload
  rclone-manager upload --remote "Web UAT" --source ./out.zip --destination /home/user/web-6080/ --streams 8
  rclone-manager upload -r prod -s ./dist/ -d /var/www/app -p Fast -y     # contents of dist (trailing slash)
  rclone-manager upload -r prod -s ./a.txt -s ./b.txt -d uploads -n        # dry run`,
      ),
  ).action(
    withContext(async (ctx, opts: TransferCliOptions) => {
      const res = await uploadWorkflow(ctx, opts);
      return res === null || res.status === 'success';
    }),
  );
}
