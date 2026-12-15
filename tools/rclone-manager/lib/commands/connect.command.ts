import type { Command } from 'commander';
import { APP_PASSWORD_ENV, connectNextcloud, type ConnectOptions } from '../ui/prompts/nextcloud-form.ts';
import { withContext } from './shared.ts';

export function registerConnect(program: Command): void {
  program
    .command('connect [server]')
    .description('Connect a Nextcloud account: approve once in the browser, no password to copy')
    .option('--name <name>', 'name for the connection')
    .option('--default-dir <path>', 'folder to start in')
    .option('--no-browser', 'print the sign-in address instead of opening it')
    .option('--user <login>', `sign in with an app password instead (asked for, or read from ${APP_PASSWORD_ENV})`)
    .option('--replace', 'replace the saved sign-in if the name already exists')
    .addHelpText(
      'after',
      `
Examples:
  rclone-manager connect https://cloud.example.com
  rclone-manager connect cloud.example.com:8443 --name Work --default-dir Projects`,
    )
    .action(
      withContext(
        async (ctx, server: string | undefined, opts: ConnectOptions) =>
          (await connectNextcloud(ctx, { ...opts, ...(server ? { server } : {}) })).ok,
      ),
    );
}
