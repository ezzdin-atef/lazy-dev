import type { AppContext } from '../../app/context.ts';
import type { RemoteInfo } from '../../services/remote.service.ts';
import { AppError } from '#shared/errors.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, icon } from '#shared/ui/theme.ts';
import { searchChoose, type Choice } from '#shared/ui/prompts.ts';
import { createRemoteInteractive } from './remote-form.ts';

export function remoteDescription(r: RemoteInfo): string {
  const where = r.host ? `${r.user ? `${r.user}@` : ''}${r.host}${r.port && r.port !== '22' ? `:${r.port}` : ''}` : '';
  return [r.nextcloud ? 'nextcloud' : r.type, where].filter(Boolean).join(' · ');
}

export function statusBadge(ctx: AppContext, name: string): string {
  const m = ctx.settings.remoteMeta(name);
  if (m.lastStatus === 'ok') return c.ok('●');
  if (m.lastStatus === 'failed') return c.err('●');
  return c.dim('○');
}

/** Searchable remote list with an inline "create new" option. */
export async function pickRemote(
  ctx: AppContext,
  opts: { message?: string; allowCreate?: boolean } = {},
): Promise<string> {
  const remotes = await withSpinner('Reading rclone config', () => ctx.remotes.list());
  const def = ctx.settings.get().defaultRemote;
  const sorted = [...remotes].sort((a, b) => (a.name === def ? -1 : b.name === def ? 1 : 0));
  const items: Array<Choice<string>> = sorted.map((r) => ({
    name: `${statusBadge(ctx, r.name)} ${r.name}  ${c.dim(remoteDescription(r))}${r.name === def ? c.dim('  (default)') : ''}`,
    value: r.name,
    keywords: `${r.name} ${r.host ?? ''} ${r.type}`,
  }));
  const add: Array<Choice<string>> =
    opts.allowCreate !== false ? [{ name: `${icon.plus} Add a server (SFTP or Nextcloud)`, value: '\u0000new' }] : [];
  const picked = await searchChoose(opts.message ?? 'Select a remote', items, {
    emptyText: 'No remotes configured yet',
    pinnedBottom: [...add, { name: c.dim(`${icon.back} Cancel`), value: '\u0000cancel' }],
  });
  if (picked === '\u0000cancel') throw new AppError('CANCELLED', 'Cancelled');
  if (picked === '\u0000new') return createRemoteInteractive(ctx);
  return picked;
}
