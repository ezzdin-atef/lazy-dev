import type { AppContext } from '../../app/context.ts';
import { remoteNameSchema } from '../../schemas/remote.schema.ts';
import { NextcloudClient } from '../../services/nextcloud/client.ts';
import type { RemoteInfo } from '../../services/remote.service.ts';
import { isCancel } from '#shared/errors.ts';
import { toAppError } from '../../utils/rclone-errors.ts';
import { formatDate } from '#shared/utils/format.ts';
import { downloadWorkflow, uploadWorkflow } from '../../workflows/transfer-workflows.ts';
import { exploreRemote } from '../browsers/remote-explorer.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { keyValueTable, makeTable } from '#shared/ui/table.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { reportError } from '../../app/report-error.ts';
import { ask, askYesNo, choose, confirmDangerous, pause, searchChoose, type Choice } from '#shared/ui/prompts.ts';
import { describeUsage } from '../prompts/nextcloud-form.ts';
import { createRemoteInteractive, CREDENTIALS_NOTE, editRemoteInteractive } from '../prompts/remote-form.ts';
import { pickRemote, remoteDescription, statusBadge } from '../prompts/remote-picker.ts';
import { sharesMenu } from './shares.menu.ts';
import { testRemote } from './test.menu.ts';

export function remotesTable(ctx: AppContext, remotes: RemoteInfo[]): string {
  const t = makeTable(['', 'Name', 'Protocol', 'Host', 'Port', 'User', 'Default dir', 'Last check']);
  for (const r of remotes) {
    const m = ctx.settings.remoteMeta(r.name);
    t.push([
      statusBadge(ctx, r.name),
      c.bold(r.name),
      r.nextcloud ? 'nextcloud' : r.type,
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
  if (info.nextcloud) {
    try {
      const account = await new NextcloudClient(await ctx.remotes.nextcloud(name)).account();
      rows.push(['account', `${account.displayName}${account.email ? ` <${account.email}>` : ''}`]);
      rows.push(['storage', describeUsage(account)]);
    } catch (err) {
      rows.push(['account', c.err(toAppError(err).message)]);
    }
  }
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
  const cloud = (await ctx.remotes.get(name)).nextcloud
    ? await ctx.remotes.nextcloud(name).catch(() => undefined)
    : undefined;
  const revoke =
    cloud && (await askYesNo('Also revoke its app password on the server (signs out anything else using it)?', true));
  await withSpinner('Deleting', () => ctx.remotes.delete(name), { success: `Deleted "${name}"` });
  ctx.settings.forgetRemote(name);
  if (cloud && revoke) {
    try {
      await new NextcloudClient(cloud).revokeAppPassword();
      out.success('App password revoked');
    } catch (err) {
      out.warn(`Could not revoke the app password: ${toAppError(err).message}. Remove it under Settings > Security.`);
    }
  }
  const using = ctx.profiles.list().filter((p) => p.spec.remote === name);
  if (using.length)
    out.warn(`${using.length} saved profile(s) still use "${name}": ${using.map((p) => p.name).join(', ')}`);
  return true;
}

/** Actions for one remote. Returns when the user goes back. */
export async function remoteActions(ctx: AppContext, initial: string): Promise<void> {
  let name = initial;
  const isCloud = (await ctx.remotes.get(name)).nextcloud !== undefined;
  let last = 'upload';
  for (;;) {
    const choices: Array<Choice<string>> = [
      { name: `${icon.upload} Upload`, value: 'upload' },
      { name: `${icon.download} Download`, value: 'download' },
      { name: `${icon.browse} Browse files`, value: 'browse' },
      ...(isCloud ? [{ name: '🤝 Share with colleagues', value: 'shares' }] : []),
      { name: `${icon.test} Test connection`, value: 'test' },
      { name: `${icon.details} View details`, value: 'details' },
      { name: `${icon.pencil}Edit${isCloud ? ' (or sign in again)' : ''}`, value: 'edit' },
      { name: `${icon.pencil}Rename`, value: 'rename' },
      { name: `${icon.home} Set as default remote`, value: 'default' },
      { name: c.err(`${icon.trash}Delete`), value: 'delete' },
      { name: c.dim(`${icon.back} Back`), value: 'back' },
    ];
    const action = await choose<string>(name, choices, { default: last });
    if (action === 'back') return;
    last = action;
    try {
      switch (action) {
        case 'upload':
          await uploadWorkflow(ctx, { remote: name });
          await pause();
          break;
        case 'download':
          await downloadWorkflow(ctx, { remote: name });
          await pause();
          break;
        case 'browse':
          await exploreRemote(ctx, name);
          break;
        case 'shares':
          await sharesMenu(ctx, name);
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
    } catch (err) {
      // Stay on this connection after a cancel or an error.
      if (isCancel(err)) out.info('Cancelled.');
      else {
        reportError(err);
        await pause();
      }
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
      pinnedBottom: [
        { name: `${icon.plus} Add a server (SFTP or Nextcloud)`, value: 'create' },
        ...(remotes.length ? [{ name: `${icon.test} Test all remotes`, value: 'testall' }] : []),
        { name: `${icon.info} About password storage`, value: 'about' },
        { name: c.dim(`${icon.back} Back`), value: 'back' },
      ],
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
