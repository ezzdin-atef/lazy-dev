import type { AppContext } from '../../app/context.ts';
import { remoteNameSchema } from '../../schemas/remote.schema.ts';
import type { RemoteInfo } from '../../services/remote.service.ts';
import { formatDate } from '../../utils/format.ts';
import { exploreRemote } from '../browsers/remote-explorer.ts';
import { withSpinner } from '../components/spinner.ts';
import { keyValueTable, makeTable } from '../components/table.ts';
import { c, icon, out } from '../components/theme.ts';
import { ask, choose, confirmDangerous, pause, searchChoose, type Choice } from '../prompts/common.ts';
import { createRemoteInteractive, CREDENTIALS_NOTE, editRemoteInteractive } from '../prompts/remote-form.ts';
import { pickRemote, remoteDescription, statusBadge } from '../prompts/remote-picker.ts';
import { testRemote } from './test.menu.ts';

export function remotesTable(ctx: AppContext, remotes: RemoteInfo[]): string {
  const t = makeTable(['', 'Name', 'Protocol', 'Host', 'Port', 'User', 'Default dir', 'Last check']);
  for (const r of remotes) {
    const m = ctx.settings.remoteMeta(r.name);
    t.push([
      statusBadge(ctx, r.name),
      c.bold(r.name),
      r.type,
      r.host ?? c.dim('-'),
      r.port ?? c.dim('-'),
      r.user ?? c.dim('-'),
      m.defaultDir ?? c.dim('~'),
      m.lastStatus
        ? `${m.lastStatus === 'ok' ? c.ok('ok') : c.err('failed')} ${c.dim(formatDate(m.lastChecked))}`
        : c.dim('never'),
    ]);
  }
  return t.toString();
}

export async function printRemoteDetails(ctx: AppContext, name: string): Promise<void> {
  const info = await ctx.remotes.get(name);
  const meta = ctx.settings.remoteMeta(name);
  const rows: Array<[string, string]> = [['Name', c.bold(name)]];
  for (const [k, v] of Object.entries(info.safeConfig)) rows.push([k, v === '(set)' ? c.dim('•••••• (hidden)') : v]);
  rows.push(['default dir (app)', meta.defaultDir ?? c.dim('login directory')]);
  rows.push(['last check', meta.lastStatus ? `${meta.lastStatus} at ${formatDate(meta.lastChecked)}` : 'never']);
  if (meta.lastError) rows.push(['last error', c.err(meta.lastError)]);
  out.heading(`${icon.details} ${name}`);
  out.line(keyValueTable(rows));
}

async function renameRemote(ctx: AppContext, name: string): Promise<string> {
  const existing = new Set(Object.keys(await ctx.remotes.dump()));
  const newName = await ask(`New name for "${name}":`, {
    required: true,
    default: name,
    validate: (v) => {
      const r = remoteNameSchema.safeParse(v);
      if (!r.success) return r.error.issues[0]?.message ?? 'Invalid name';
      return v.trim() !== name && existing.has(v.trim()) ? 'That name is taken' : true;
    },
  });
  if (newName === name) return name;
  await withSpinner('Renaming in the rclone config', () => ctx.remotes.rename(name, newName), {
    success: `Renamed to "${newName}"`,
  });
  ctx.settings.renameRemote(name, newName);
  const n = ctx.profiles.renameRemote(name, newName);
  if (n) out.info(`Updated ${n} saved profile(s) to use the new name.`);
  return newName;
}

async function deleteRemote(ctx: AppContext, name: string): Promise<boolean> {
  out.warn(`This removes "${name}" from your rclone config (files on the server are not touched).`);
  if (!(await confirmDangerous(`Delete remote "${name}"?`, name))) {
    out.info('Not deleted.');
    return false;
  }
  await withSpinner('Deleting', () => ctx.remotes.delete(name), { success: `Deleted "${name}"` });
  ctx.settings.forgetRemote(name);
  const using = ctx.profiles.list().filter((p) => p.spec.remote === name);
  if (using.length)
    out.warn(`${using.length} saved profile(s) still use "${name}": ${using.map((p) => p.name).join(', ')}`);
  return true;
}

/** Actions for one remote. Returns when the user goes back. */
export async function remoteActions(ctx: AppContext, initial: string): Promise<void> {
  let name = initial;
  for (;;) {
    const action = await choose<string>(`${name}`, [
      { name: `${icon.browse} Browse files`, value: 'browse' },
      { name: `${icon.test} Test connection`, value: 'test' },
      { name: `${icon.details} View details`, value: 'details' },
      { name: `${icon.pencil}Edit`, value: 'edit' },
      { name: `${icon.pencil}Rename`, value: 'rename' },
      { name: `${icon.home} Set as default remote`, value: 'default' },
      { name: c.err(`${icon.trash}Delete`), value: 'delete' },
      { name: c.dim(`${icon.back} Back`), value: 'back' },
    ]);
    switch (action) {
      case 'back':
        return;
      case 'browse':
        await exploreRemote(ctx, name);
        break;
      case 'test':
        await testRemote(ctx, name);
        await pause();
        break;
      case 'details':
        await printRemoteDetails(ctx, name);
        await pause();
        break;
      case 'edit':
        await editRemoteInteractive(ctx, await ctx.remotes.get(name));
        break;
      case 'rename':
        name = await renameRemote(ctx, name);
        break;
      case 'default':
        ctx.settings.update((s) => ({ ...s, defaultRemote: name }));
        out.success(`"${name}" is now the default remote.`);
        break;
      case 'delete':
        if (await deleteRemote(ctx, name)) return;
        break;
    }
  }
}

export async function remotesMenu(ctx: AppContext): Promise<void> {
  for (;;) {
    const remotes = await withSpinner('Reading rclone config', () => ctx.remotes.list());
    out.heading(`${icon.server}Remote servers ${c.dim(`(${remotes.length})`)}`);
    if (remotes.length) out.line(remotesTable(ctx, remotes));
    else out.line(c.dim('  No remotes yet. Create one below — it is saved in your normal rclone config.'));

    const items: Array<Choice<string>> = remotes.map((r) => ({
      name: `${statusBadge(ctx, r.name)} ${r.name}  ${c.dim(remoteDescription(r))}`,
      value: `r:${r.name}`,
      keywords: `${r.name} ${r.host ?? ''}`,
    }));
    const pick = await searchChoose<string>('Select a remote or an action', items, {
      pinned: [
        { name: `${icon.plus} Create a new SFTP server`, value: 'create' },
        ...(remotes.length ? [{ name: `${icon.test} Test all remotes`, value: 'testall' }] : []),
        { name: `${icon.info} About password storage`, value: 'about' },
      ],
      pinnedBottom: [{ name: c.dim(`${icon.back} Back`), value: 'back' }],
    });
    if (pick === 'back') return;
    if (pick === 'create') {
      const name = await createRemoteInteractive(ctx);
      await remoteActions(ctx, name);
    } else if (pick === 'about') {
      out.line(CREDENTIALS_NOTE);
      await pause();
    } else if (pick === 'testall') {
      for (const r of remotes) await testRemote(ctx, r.name);
      await pause();
    } else {
      await remoteActions(ctx, pick.slice(2));
    }
  }
}

export { pickRemote };
