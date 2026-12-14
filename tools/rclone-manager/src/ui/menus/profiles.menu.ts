import path from 'node:path';
import type { AppContext } from '../../app/context.js';
import type { Profile } from '../../schemas/history.schema.js';
import type { TransferSpec } from '../../schemas/transfer.schema.js';
import { cleanLocalPath, displayRemotePath, joinRemote, normalizeRemotePath, remoteSpec } from '../../utils/paths.js';
import { reviewAndRun } from '../../workflows/run-transfer.js';
import { pickLocalDirectory, pickLocalSource } from '../browsers/local-browser.js';
import { pickRemoteDirectory, pickRemoteSources } from '../browsers/remote-browser.js';
import { formatDate } from '../../utils/format.js';
import { c, icon, out } from '../components/theme.js';
import { ask, choose, confirmDangerous, searchChoose, type Choice } from '../prompts/common.js';
import { pickRemote } from '../prompts/remote-picker.js';
import { editAdvanced, pickPreset } from '../prompts/transfer-options.prompt.js';

function sourceText(spec: TransferSpec): string {
  const names = spec.entries.map((e) => e.name + (e.isDir ? '/' : ''));
  if (spec.direction === 'upload') {
    if (names.length === 0) return `${spec.sourceBase}${path.sep}`;
    if (names.length === 1) return path.join(spec.sourceBase, names[0]!);
    return `${spec.sourceBase}${path.sep}{${names.join(', ')}}`;
  }
  const base = displayRemotePath(spec.sourceBase);
  if (names.length === 0) return remoteSpec(spec.remote, `${base}/`);
  if (names.length === 1) return remoteSpec(spec.remote, joinRemote(spec.sourceBase, names[0]!));
  return remoteSpec(spec.remote, `${base}/{${names.join(', ')}}`);
}

export function describeProfile(p: Profile): string {
  const s = p.spec;
  const dest = s.direction === 'upload' ? remoteSpec(s.remote, displayRemotePath(s.destination)) : s.destination;
  return [
    `${s.direction === 'upload' ? icon.profile : icon.download} ${c.bold(p.name)}`,
    `   ${c.dim('Source:     ')} ${sourceText(s)}`,
    `   ${c.dim('Destination:')} ${dest}`,
    `   ${c.dim('Preset:     ')} ${s.options.preset} ${c.dim(`(${s.options.streams} streams · ${s.options.transfers} files)`)}${s.options.dryRun ? c.warn(' · dry run') : ''}`,
    `   ${c.dim('Last run:   ')} ${p.lastRunAt ? formatDate(p.lastRunAt) : 'never'}`,
  ].join('\n');
}

export async function runProfile(ctx: AppContext, profile: Profile, opts: { yes?: boolean } = {}): Promise<boolean> {
  out.line(describeProfile(profile));
  const result = await reviewAndRun(ctx, profile.spec, {
    yes: opts.yes,
    profile: profile.name,
    allowSaveProfile: false,
  });
  ctx.profiles.update(profile.id, { lastRunAt: new Date().toISOString() });
  return result?.status === 'success';
}

async function buildSpec(ctx: AppContext, start?: TransferSpec): Promise<TransferSpec> {
  const direction =
    start?.direction ??
    (await choose('Direction', [
      { name: `${icon.upload} Upload (local → server)`, value: 'upload' as const },
      { name: `${icon.download} Download (server → local)`, value: 'download' as const },
    ]));
  const remote = await pickRemote(ctx, { message: 'Which server?' });
  const type = (await ctx.remotes.get(remote)).type;
  const options0 = start?.options ?? ctx.settings.defaultTransferOptions();
  if (direction === 'upload') {
    const sel = await pickLocalSource(ctx, `${remote}:<destination>`);
    const destination = await pickRemoteDirectory(ctx, remote, { message: 'Destination directory' });
    let options = await pickPreset(ctx, options0);
    options = await editAdvanced(ctx, options, { remoteType: type, direction });
    return { direction, remote, sourceBase: sel.base, entries: sel.entries, destination, options };
  }
  const sel = await pickRemoteSources(ctx, remote);
  const destination = await pickLocalDirectory(ctx);
  let options = await pickPreset(ctx, options0);
  options = await editAdvanced(ctx, options, { remoteType: type, direction });
  return { direction, remote, sourceBase: sel.base, entries: sel.entries, destination, options };
}

async function editProfile(ctx: AppContext, p: Profile): Promise<void> {
  for (;;) {
    out.line(describeProfile(p));
    const what = await choose<string>('Edit what?', [
      { name: 'Name', value: 'name' },
      { name: 'Source', value: 'source' },
      { name: 'Destination', value: 'dest' },
      { name: 'Preset', value: 'preset' },
      { name: 'Advanced settings', value: 'advanced' },
      { name: 'Everything (start over)', value: 'all' },
      { name: c.dim(`${icon.back} Done`), value: 'done' },
    ]);
    const s = p.spec;
    if (what === 'done') return;
    if (what === 'name') {
      const name = await ask('Profile name:', {
        required: true,
        default: p.name,
        validate: (v) => (ctx.profiles.nameTaken(v, p.id) ? 'Name taken' : true),
      });
      p = ctx.profiles.update(p.id, { name });
      continue;
    }
    let spec: TransferSpec = s;
    if (what === 'all') spec = await buildSpec(ctx, s);
    else if (what === 'preset') spec = { ...s, options: await pickPreset(ctx, s.options) };
    else if (what === 'advanced') {
      const type = (await ctx.remotes.get(s.remote)).type;
      spec = { ...s, options: await editAdvanced(ctx, s.options, { remoteType: type, direction: s.direction }) };
    } else if (what === 'source') {
      if (s.direction === 'upload') {
        const sel = await pickLocalSource(ctx);
        spec = { ...s, sourceBase: sel.base, entries: sel.entries };
      } else {
        const sel = await pickRemoteSources(ctx, s.remote, s.sourceBase);
        spec = { ...s, sourceBase: sel.base, entries: sel.entries };
      }
    } else if (what === 'dest') {
      if (s.direction === 'upload')
        spec = { ...s, destination: await pickRemoteDirectory(ctx, s.remote, { start: s.destination }) };
      else spec = { ...s, destination: await pickLocalDirectory(ctx) };
    }
    p = ctx.profiles.update(p.id, { spec });
    out.success('Profile saved.');
  }
}

export async function profilesMenu(ctx: AppContext): Promise<void> {
  for (;;) {
    const profiles = ctx.profiles.list();
    out.heading(`${icon.profile} Saved transfer profiles ${c.dim(`(${profiles.length})`)}`);
    const items: Array<Choice<string>> = profiles.map((p) => ({
      name: `${p.spec.direction === 'upload' ? icon.upload : icon.download} ${p.name}  ${c.dim(`${p.spec.remote} · ${p.spec.options.preset}`)}`,
      value: p.id,
      keywords: `${p.name} ${p.spec.remote} ${p.spec.destination}`,
    }));
    const pick = await searchChoose('Pick a profile', items, {
      pinned: [{ name: `${icon.plus} Create a profile`, value: '\u0000new' }],
      emptyText: 'No profiles yet. Create one here, or choose "Save as profile" when reviewing a transfer.',
      pinnedBottom: [{ name: c.dim(`${icon.back} Back`), value: '\u0000back' }],
    });
    if (pick === '\u0000back') return;
    if (pick === '\u0000new') {
      const spec = await buildSpec(ctx);
      const name = await ask('Profile name:', {
        required: true,
        validate: (v) => (ctx.profiles.nameTaken(v) ? 'Name taken' : true),
      });
      const p = ctx.profiles.create(name, spec);
      out.success(`Created "${p.name}". Run it any time with: rclone-manager profile run "${p.name}"`);
      continue;
    }
    const profile = profiles.find((p) => p.id === pick)!;
    out.line(describeProfile(profile));
    const action = await choose<string>(profile.name, [
      { name: c.ok(`${icon.profile} Run now`), value: 'run' },
      { name: `${icon.pencil}Edit`, value: 'edit' },
      { name: `${icon.plus} Duplicate`, value: 'dup' },
      { name: c.err(`${icon.trash}Delete`), value: 'delete' },
      { name: c.dim(`${icon.back} Back`), value: 'back' },
    ]);
    if (action === 'run') await runProfile(ctx, profile);
    else if (action === 'edit') await editProfile(ctx, profile);
    else if (action === 'dup') out.success(`Created "${ctx.profiles.duplicate(profile.id).name}".`);
    else if (action === 'delete' && (await confirmDangerous(`Delete profile "${profile.name}"?`, profile.name))) {
      ctx.profiles.delete(profile.id);
      out.success('Profile deleted. (No files were touched.)');
    }
  }
}

/** Helpers used by `profile create` on the command line. */
export function specFromPaths(
  direction: 'upload' | 'download',
  remote: string,
  source: string,
  destination: string,
  options: TransferSpec['options'],
): TransferSpec {
  if (direction === 'upload') {
    const p = cleanLocalPath(source);
    const contents = /[\\/]$/.test(source.trim());
    return {
      direction,
      remote,
      sourceBase: contents ? p : path.dirname(p),
      entries: contents ? [] : [{ name: path.basename(p), isDir: true }],
      destination: normalizeRemotePath(destination),
      options,
    };
  }
  const n = normalizeRemotePath(source);
  return { direction, remote, sourceBase: n, entries: [], destination: cleanLocalPath(destination), options };
}
