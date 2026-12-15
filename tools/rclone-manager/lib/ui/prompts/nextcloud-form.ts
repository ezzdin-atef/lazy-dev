import type { AppContext } from '../../app/context.ts';
import { remoteNameSchema } from '../../schemas/remote.schema.ts';
import { NextcloudClient, type NextcloudAccount } from '../../services/nextcloud/client.ts';
import { parseServerUrl, webdavUrl } from '../../services/nextcloud/location.ts';
import { probeNextcloud, startLogin, waitForLogin, type NextcloudServer } from '../../services/nextcloud/sign-in.ts';
import { AppError } from '#shared/errors.ts';
import { toAppError } from '../../utils/rclone-errors.ts';
import { formatBytes } from '#shared/utils/format.ts';
import { logger } from '../../utils/logger.ts';
import { openUrl } from '#shared/utils/open-url.ts';
import { normalizeRemotePath } from '../../utils/paths.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, out } from '#shared/ui/theme.ts';
import { testRemote } from '../menus/test.menu.ts';
import { ask, askSecret, askYesNo, choose, isInteractive } from '#shared/ui/prompts.ts';

export interface ConnectOptions {
  server?: string;
  name?: string;
  defaultDir?: string;
  /** Sign in with a username and app password instead of the browser. */
  user?: string;
  /** False: only print the sign-in address. */
  browser?: boolean;
  /** Replace the saved sign-in of an existing remote without asking. */
  replace?: boolean;
}

export const APP_PASSWORD_ENV = 'RCLONE_MANAGER_APP_PASSWORD';

export function describeUsage(a: NextcloudAccount): string {
  if (a.usedBytes === undefined) return 'unknown';
  if (a.quotaBytes === undefined) return `${formatBytes(a.usedBytes)} used (no limit)`;
  return `${formatBytes(a.usedBytes)} of ${formatBytes(a.quotaBytes)} used (${Math.round((a.usedBytes / a.quotaBytes) * 100)}%)`;
}

/** Run a cancellable wait: Ctrl+C rejects with CANCELLED instead of ending the whole program. */
async function withInterrupt<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.on('SIGINT', onSigint);
  try {
    return await fn(controller.signal);
  } finally {
    process.off('SIGINT', onSigint);
  }
}

interface SignedIn {
  credentials: { login: string; password: string };
  account: NextcloudAccount;
}

/** Ask for a login and app password, with another chance after a typo. */
async function signInWithPassword(base: string, user?: string): Promise<SignedIn> {
  const saved = process.env[APP_PASSWORD_ENV];
  if (!saved && !isInteractive())
    throw new AppError('NOT_INTERACTIVE', 'Missing the app password', { hint: `Set ${APP_PASSWORD_ENV}.` });
  if (!saved) {
    out.info('Create an app password here (at the bottom of the page), then enter it below:');
    out.line(`  ${c.path(`${base}/index.php/settings/user/security`)}`);
  }
  let login = '';
  for (let attempt = 1; ; attempt++) {
    login = user ?? (await ask('Login name (shown next to the app password):', { required: true, default: login }));
    const password = saved || (await askSecret('App password (hidden):', { required: true })).trim();
    const credentials = { login, password };
    try {
      const account = await withSpinner('Signing in', () => new NextcloudClient({ base, ...credentials }).account());
      return { credentials, account };
    } catch (err) {
      if (saved || attempt >= 3 || !(err instanceof AppError) || err.code !== 'AUTH_FAILED') throw err;
      out.fail('Nextcloud did not accept that login name and app password. Try again.');
    }
  }
}

async function signInWithBrowser(base: string, open: boolean): Promise<SignedIn> {
  const flow = await startLogin(base);
  const opened = open && (await openUrl(flow.loginUrl));
  out.info(opened ? 'Approve the connection in your browser. If it did not open, go to:' : 'Open this address:');
  out.line(`  ${c.path(flow.loginUrl)}`);
  const credentials = await withSpinner(
    'Waiting for you to approve in the browser (Ctrl+C to cancel)',
    () => withInterrupt((signal) => waitForLogin(flow, { signal })),
    { success: 'Approved' },
  );
  return { credentials, account: await new NextcloudClient({ base, ...credentials }).account() };
}

async function askServer(ctx: AppContext): Promise<string> {
  const known = (await ctx.remotes.list()).find((r) => r.nextcloud)?.nextcloud?.base;
  return ask('Nextcloud address (paste any page address from your browser):', {
    required: true,
    ...(known ? { default: known } : {}),
    validate: (v) => {
      try {
        parseServerUrl(v);
        return true;
      } catch (err) {
        return toAppError(err).message;
      }
    },
  });
}

async function checkTransport(base: string): Promise<void> {
  const url = new URL(base);
  if (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return;
  out.warn('This address uses http://, so your password and files would travel unencrypted.');
  if (!isInteractive() || !(await askYesNo('Continue without encryption?', false)))
    throw new AppError('INVALID_INPUT', 'Not connected', { hint: 'Use the https:// address of the server.' });
}

/** Pick the remote name. An existing Nextcloud remote can be signed in again; other remotes are never replaced. */
async function resolveName(ctx: AppContext, server: NextcloudServer, opts: ConnectOptions): Promise<string> {
  const remotes = await ctx.remotes.list();
  const taken = (name: string) => remotes.find((r) => r.name === name.trim());
  const check = (name: string): true | string => {
    const r = remoteNameSchema.safeParse(name);
    if (!r.success) return r.error.issues[0]?.message ?? 'Invalid name';
    const other = taken(name);
    return other && !other.nextcloud ? `"${other.name}" is already used by a ${other.type} remote` : true;
  };
  const suggestions = [
    remotes.find((r) => r.nextcloud?.base === server.base)?.name,
    server.brand,
    new URL(server.base).hostname,
    'Nextcloud',
  ];
  const suggested = suggestions.find((s) => s !== undefined && check(s) === true && !(isInteractive() && taken(s)));

  let name = opts.name?.trim();
  if (name === undefined) {
    if (isInteractive())
      name = await ask('Name for this connection:', { required: true, default: suggested ?? '', validate: check });
    else name = suggested ?? 'Nextcloud';
  }
  const problem = check(name);
  if (problem !== true) throw new AppError('INVALID_INPUT', problem, { hint: 'Pass another --name.' });

  const existing = taken(name);
  if (existing && !opts.replace) {
    if (!isInteractive())
      throw new AppError('INVALID_INPUT', `"${name}" already exists`, {
        hint: 'Add --replace to sign in again, or pass another --name.',
      });
    out.info(`"${name}" is already connected to ${existing.nextcloud?.base} as ${existing.user ?? 'unknown'}.`);
    if (!(await askYesNo('Sign in again and replace its saved sign-in?', true)))
      throw new AppError('CANCELLED', 'Cancelled');
  }
  return name;
}

/** Connect a Nextcloud account: find the server, sign in, save the remote, test it. */
export async function connectNextcloud(
  ctx: AppContext,
  opts: ConnectOptions = {},
): Promise<{ name: string; ok: boolean }> {
  out.heading('Connect Nextcloud');
  if (!opts.server && !isInteractive())
    throw new AppError('NOT_INTERACTIVE', 'Missing the server address', {
      hint: 'Run `rclone-manager connect https://cloud.example.com`.',
    });
  const base = parseServerUrl(opts.server ?? (await askServer(ctx)));
  const saved = (await ctx.remotes.list()).find((r) => r.nextcloud?.base === base);
  if (saved && isInteractive() && !opts.name && !opts.user && !opts.replace) {
    const what = await choose(`You are already connected to this server as "${saved.name}"`, [
      { name: 'Use the saved connection', value: 'use' as const },
      { name: 'Sign in again (if it stopped working)', value: 'again' as const },
      { name: 'Add another account', value: 'other' as const },
    ]);
    if (what === 'use') return { name: saved.name, ok: true };
    if (what === 'again') opts = { ...opts, name: saved.name, replace: true };
  }
  await checkTransport(base);
  const server = await withSpinner(`Looking for Nextcloud at ${base}`, () => probeNextcloud(base));
  out.success(`Found ${server.brand ? `${server.brand} ` : ''}${c.dim(`(Nextcloud ${server.version} at ${base})`)}`);
  if (server.maintenance)
    throw new AppError('NETWORK', 'The server is in maintenance mode', { hint: 'Try again later.' });

  const name = await resolveName(ctx, server, opts);

  const signIn = opts.user
    ? ('password' as const)
    : !isInteractive() || opts.browser === false
      ? ('browser' as const)
      : await choose('How do you want to sign in?', [
          { name: 'With my browser', value: 'browser' as const, description: 'Click "Grant access" and you are done' },
          {
            name: 'With an app password',
            value: 'password' as const,
            description: 'One you created on the website under Settings > Security',
          },
        ]);
  const { credentials, account } =
    signIn === 'password'
      ? await signInWithPassword(base, opts.user)
      : await signInWithBrowser(base, opts.browser !== false);

  const client = new NextcloudClient({ base, ...credentials });
  try {
    const previous = (await ctx.remotes.list()).find((r) => r.name === name)?.nextcloud;
    // Keep pointing at the same sub-folder when the same account signs in again.
    const keep = previous?.base === base && previous.userId === account.id ? previous.rootDir : '';
    const folder = keep.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    await withSpinner('Saving the connection', () =>
      ctx.remotes.saveNextcloud({
        name,
        url: webdavUrl(base, account.id) + folder,
        user: credentials.login,
        password: credentials.password,
      }),
    );
  } catch (err) {
    // Do not leave an unused app password behind (only one this run created).
    if (signIn === 'browser') await client.revokeAppPassword().catch((e: unknown) => logger.warn('revoke failed', e));
    throw err;
  }
  out.success(`Signed in as ${c.bold(account.displayName)}  ${c.dim(describeUsage(account))}`);

  if (opts.defaultDir !== undefined)
    ctx.settings.setRemoteMeta(name, { defaultDir: normalizeRemotePath(opts.defaultDir) || undefined });
  if (!ctx.settings.get().defaultRemote) ctx.settings.update((s) => ({ ...s, defaultRemote: name }));
  const ok = await testRemote(ctx, name);
  if (ok) out.info(`Saved. From now on just pick "${name}" in the main menu.`);
  return { name, ok };
}
