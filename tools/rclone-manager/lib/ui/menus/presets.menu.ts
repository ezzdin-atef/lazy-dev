import type { AppContext } from '../../app/context.ts';
import { BUILT_IN_PRESETS, CUSTOM_PRESET, LOAD_WARNING, isBuiltInPreset } from '../../config/presets.ts';
import { presetSchema, type Preset } from '../../schemas/transfer.schema.ts';
import { makeTable } from '../components/table.ts';
import { c, icon, out } from '../components/theme.ts';
import { ask, askNumber, choose, confirmDangerous } from '../prompts/common.ts';

export function presetsTable(ctx: AppContext): string {
  const s = ctx.settings.get();
  const t = makeTable(['Preset', 'Streams', 'File transfers', 'Notes']);
  for (const p of [...BUILT_IN_PRESETS, ...s.customPresets]) {
    const isDefault = p.name === s.defaultPreset;
    t.push([
      `${isDefault ? c.ok('★ ') : '  '}${p.name}`,
      String(p.streams),
      String(p.transfers),
      c.dim(`${isBuiltInPreset(p.name) ? '' : 'custom · '}${p.description ?? ''}`),
    ]);
  }
  t.push([`  ${CUSTOM_PRESET}`, c.dim('you choose'), c.dim('you choose'), c.dim('set per transfer')]);
  return t.toString();
}

async function editPreset(ctx: AppContext, existing?: Preset): Promise<void> {
  const taken = new Set([...BUILT_IN_PRESETS, ...ctx.settings.get().customPresets].map((p) => p.name.toLowerCase()));
  const name = await ask('Preset name:', {
    required: true,
    ...(existing ? { default: existing.name } : {}),
    validate: (v) => {
      const lower = v.trim().toLowerCase();
      if (lower === CUSTOM_PRESET.toLowerCase()) return '"Custom" is reserved';
      if (lower !== existing?.name.toLowerCase() && taken.has(lower)) return 'That name is taken';
      return true;
    },
  });
  const streams = await askNumber('Streams per file (1-64):', { default: existing?.streams ?? 4, min: 1, max: 64 });
  const transfers = await askNumber('Files at the same time (1-64):', {
    default: existing?.transfers ?? 4,
    min: 1,
    max: 64,
  });
  const checkers = await askNumber('Checkers (1-128):', { default: existing?.checkers ?? 8, min: 1, max: 128 });
  const description = await ask('Short description (optional):', { default: existing?.description ?? '' });
  const preset = presetSchema.parse({ name, streams, transfers, checkers, ...(description ? { description } : {}) });
  ctx.settings.update((s) => ({
    ...s,
    customPresets: [...s.customPresets.filter((p) => p.name !== existing?.name), preset],
    defaultPreset: existing && s.defaultPreset === existing.name ? preset.name : s.defaultPreset,
  }));
  out.success(`Saved preset "${preset.name}".`);
}

export async function presetsMenu(ctx: AppContext): Promise<void> {
  for (;;) {
    out.heading(`${icon.preset} Transfer presets`);
    out.line(presetsTable(ctx));
    out.line(c.dim(LOAD_WARNING));
    const custom = ctx.settings.get().customPresets;
    const action = await choose<string>('Presets', [
      { name: `${icon.check} Set the default preset`, value: 'default' },
      { name: `${icon.plus} Create a custom preset`, value: 'create' },
      ...(custom.length
        ? [
            { name: `${icon.pencil}Edit a custom preset`, value: 'edit' },
            { name: `${icon.trash}Delete a custom preset`, value: 'delete' },
          ]
        : []),
      { name: c.dim(`${icon.back} Back`), value: 'back' },
    ]);
    if (action === 'back') return;
    if (action === 'default') {
      const all = [...BUILT_IN_PRESETS, ...custom];
      const name = await choose(
        'Default preset for new transfers',
        all.map((p) => ({
          name: `${p.name} ${c.dim(`(${p.streams} streams · ${p.transfers} files)`)}`,
          value: p.name,
        })),
        { default: ctx.settings.get().defaultPreset },
      );
      const p = all.find((x) => x.name === name)!;
      ctx.settings.update((s) => ({
        ...s,
        defaultPreset: name,
        transferDefaults: { ...s.transferDefaults, preset: name, streams: p.streams, transfers: p.transfers },
      }));
      out.success(`Default preset: ${name}`);
    } else if (action === 'create') {
      await editPreset(ctx);
    } else {
      const name = await choose(
        'Which preset?',
        custom.map((p) => ({ name: p.name, value: p.name })),
      );
      const preset = custom.find((p) => p.name === name)!;
      if (action === 'edit') await editPreset(ctx, preset);
      else if (await confirmDangerous(`Delete preset "${name}"?`, name)) {
        ctx.settings.update((s) => ({
          ...s,
          customPresets: s.customPresets.filter((p) => p.name !== name),
          defaultPreset: s.defaultPreset === name ? 'Standard' : s.defaultPreset,
        }));
        out.success(`Deleted preset "${name}".`);
      }
    }
  }
}
