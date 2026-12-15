import { Separator, ask, askYesNo, choose, type Choice } from '#shared/ui/prompts.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import type { SavedConnection, SavedConnections } from './saved-connections.ts';

export type PickedConnection<T, Extra extends string> =
  { kind: 'saved'; connection: SavedConnection<T> } | { kind: 'new' } | { kind: Extra };

/** "Which connection?": the saved ones first, then the extra choices, a new one, and a way to manage them. */
export async function pickConnection<T, Extra extends string = never>(
  saved: SavedConnections<T>,
  opts: {
    message: string;
    newLabel: string;
    describe: (settings: T) => string;
    /** Ask for new settings, with these as the starting point. */
    edit: (settings: T) => Promise<T>;
    extra?: Array<{ name: string; value: Extra }>;
    /** Already chosen for the other side, so an unlikely answer here: shown last. */
    isOtherSide?: (settings: T) => boolean;
  },
): Promise<PickedConnection<T, Extra>> {
  type Pick = PickedConnection<T, Extra> | { kind: 'manage' };
  for (;;) {
    const isLast = (item: SavedConnection<T>): number => Number(opts.isOtherSide?.(item.settings) ?? false);
    const list = saved.list().sort((a, b) => isLast(a) - isLast(b));
    const extra = opts.extra ?? [];
    if (!list.length) out.info('No saved connections yet. You can save this one once it works.');
    if (!list.length && !extra.length) return { kind: 'new' };
    const connections = list.map((connection): Choice<Pick> => ({
      name: `${c.bold(connection.name)}  ${c.dim(opts.describe(connection.settings))}`,
      value: { kind: 'saved', connection },
    }));
    const picked = await choose<Pick>(opts.message, [
      ...connections,
      ...(connections.length ? [new Separator()] : []),
      ...extra.map((e): Choice<Pick> => ({ name: e.name, value: { kind: e.value } as Pick })),
      { name: `${icon.plus} ${opts.newLabel}`, value: { kind: 'new' } },
      ...(list.length
        ? [{ name: `${icon.settings}Edit, rename or remove a saved one`, value: { kind: 'manage' } as Pick }]
        : []),
    ]);
    if (picked.kind !== 'manage') return picked as PickedConnection<T, Extra>;
    await manageConnection(saved, opts.describe, opts.edit);
  }
}

/** Change, rename or remove one saved connection. */
async function manageConnection<T>(
  saved: SavedConnections<T>,
  describe: (settings: T) => string,
  edit: (settings: T) => Promise<T>,
): Promise<void> {
  const connection = await choose<SavedConnection<T> | null>('Which connection?', [
    ...saved.list().map((item) => ({
      name: `${c.bold(item.name)}  ${c.dim(describe(item.settings))}`,
      value: item,
    })),
    { name: c.dim(`${icon.back} Back`), value: null },
  ]);
  if (!connection) return;
  const { name, settings } = connection;
  const action = await choose<'edit' | 'rename' | 'remove' | 'back'>(`${name}:`, [
    { name: 'Change its settings', value: 'edit' },
    { name: 'Rename', value: 'rename' },
    { name: 'Remove', value: 'remove' },
    { name: c.dim(`${icon.back} Back`), value: 'back' },
  ]);
  switch (action) {
    case 'edit':
      saved.save(name, await edit(settings));
      out.success(`Updated "${name}".`);
      return;
    case 'rename': {
      const newName = await ask('New name:', {
        required: true,
        default: name,
        validate: (v) => {
          const taken = saved.find(v);
          return !taken || taken.name === name || `"${taken.name}" already exists.`;
        },
      });
      saved.rename(name, newName);
      out.success(`Renamed "${name}" to "${newName}".`);
      return;
    }
    case 'remove':
      if (!(await askYesNo(`Remove "${name}" from this computer? Nothing on the server changes.`, false))) return;
      saved.remove(name);
      out.success(`Removed "${name}".`);
  }
}

/**
 * Offer to keep a connection that just worked, so next time it is one keypress. Asks nothing when it is
 * saved already. `savedAs`: the saved connection these settings are a correction of.
 */
export async function offerToSave<T>(
  saved: SavedConnections<T>,
  settings: T,
  suggestedName: string,
  savedAs?: string,
): Promise<void> {
  if (saved.has(settings)) return;
  if (savedAs && (await askYesNo(`Update the saved connection "${savedAs}" with these settings?`, true))) {
    saved.save(savedAs, settings);
    out.success(`Updated "${savedAs}".`);
    return;
  }
  if (savedAs || !(await askYesNo('Save this connection, so you can just pick it next time?', true))) return;
  for (;;) {
    const name = await ask('Name for this connection:', { required: true, default: suggestedName });
    if (saved.find(name) && !(await askYesNo(`"${name}" already exists. Replace it?`, false))) continue;
    saved.save(name, settings);
    out.success(`Saved "${name}" ${c.dim(`with its password in ${saved.file}`)}`);
    return;
  }
}
