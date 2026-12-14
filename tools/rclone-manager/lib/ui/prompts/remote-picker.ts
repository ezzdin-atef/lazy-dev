import type { AppContext } from '../../app/context.ts';
import type { RemoteInfo } from '../../services/remote.service.ts';
import { AppError } from '../../utils/errors.ts';
import { withSpinner } from '../components/spinner.ts';
import { c, icon } from '../components/theme.ts';
import { searchChoose, type Choice } from './common.ts';
import { createRemoteInteractive } from './remote-form.ts';

export function remoteDescription(r: RemoteInfo): string {
  const where = r.host ? `${r.user ? `${r.user}@` : ''}${r.host}${r.port && r.port !== '22' ? `:${r.port}` : ''}` : '';
  return [r.type, where].filter(Boolean).join(' · ');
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
  const pinned: Array<Choice<string>> =
    opts.allowCreate !== false ? [{ name: `${icon.plus} Create a new SFTP server`, value: '\u0000new' }] : [];
  const picked = await searchChoose(opts.message ?? 'Select a remote server', items, {
    pinned,
    emptyText: 'No remotes configured yet',
    pinnedBottom: [{ name: c.dim(`${icon.back} Cancel`), value: '\u0000cancel' }],
  });
  if (picked === '\u0000cancel') throw new AppError('CANCELLED', 'Cancelled');
  if (picked === '\u0000new') return createRemoteInteractive(ctx);
  return picked;
}
