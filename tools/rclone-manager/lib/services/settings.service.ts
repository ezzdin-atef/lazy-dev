import path from 'node:path';
import { JsonStore } from '#shared/storage/json-store.ts';
import { BUILT_IN_PRESETS, findPreset } from '../config/presets.ts';
import { settingsSchema, type RemoteMeta, type Settings } from '../schemas/settings.schema.ts';
import { transferOptionsSchema, type Preset, type TransferOptions } from '../schemas/transfer.schema.ts';
import { pushRecent } from '../utils/paths.ts';

/** App preferences. Credentials are never stored here: rclone keeps them in its own config. */
export class SettingsService {
  private readonly store: JsonStore<typeof settingsSchema>;
  private cache: Settings | undefined;

  constructor(configDir: string) {
    this.store = new JsonStore(path.join(configDir, 'settings.json'), settingsSchema, () => ({}));
  }

  get file(): string {
    return this.store.file;
  }

  get(): Settings {
    this.cache ??= this.store.read();
    return this.cache;
  }

  update(fn: (s: Settings) => Settings): Settings {
    this.cache = this.store.write(fn(structuredClone(this.get())));
    return this.cache;
  }

  presets(): Preset[] {
    const custom = this.get().customPresets;
    return [...BUILT_IN_PRESETS, ...custom];
  }

  /** Remembered transfer settings merged over the default preset. */
  defaultTransferOptions(): TransferOptions {
    const s = this.get();
    const preset = findPreset(s.transferDefaults.preset ?? s.defaultPreset, s.customPresets) ?? BUILT_IN_PRESETS[0]!;
    return transferOptionsSchema.parse({
      ...s.transferDefaults,
      preset: preset.name,
      streams: s.transferDefaults.streams ?? preset.streams,
      transfers: s.transferDefaults.transfers ?? preset.transfers,
      checkers: s.transferDefaults.checkers ?? preset.checkers ?? 8,
      // Never carry a dry run or one-off filters over to the next transfer.
      dryRun: false,
      include: [],
      exclude: [],
    });
  }

  rememberTransferOptions(opts: TransferOptions): void {
    const { dryRun: _dryRun, include: _include, exclude: _exclude, ...keep } = opts;
    this.update((s) => ({ ...s, transferDefaults: keep }));
  }

  addRecentSource(p: string): void {
    this.update((s) => ({
      ...s,
      recent: { ...s.recent, sources: pushRecent(s.recent.sources, p, s.maxRecent, samePath) },
    }));
  }

  addRecentLocalDestination(p: string): void {
    this.update((s) => ({
      ...s,
      recent: { ...s.recent, localDestinations: pushRecent(s.recent.localDestinations, p, s.maxRecent, samePath) },
    }));
  }

  addRecentRemotePath(remote: string, p: string): void {
    this.update((s) => ({
      ...s,
      recent: {
        ...s.recent,
        remotePaths: pushRecent(
          s.recent.remotePaths,
          { remote, path: p },
          s.maxRecent,
          (a, b) => a.remote === b.remote && a.path === b.path,
        ),
      },
    }));
  }

  remoteMeta(name: string): RemoteMeta {
    return this.get().remoteMeta[name] ?? {};
  }

  setRemoteMeta(name: string, patch: Partial<RemoteMeta>): void {
    this.update((s) => ({ ...s, remoteMeta: { ...s.remoteMeta, [name]: { ...s.remoteMeta[name], ...patch } } }));
  }

  renameRemote(oldName: string, newName: string): void {
    this.update((s) => {
      const meta = { ...s.remoteMeta };
      if (meta[oldName]) {
        meta[newName] = meta[oldName];
        delete meta[oldName];
      }
      return {
        ...s,
        defaultRemote: s.defaultRemote === oldName ? newName : s.defaultRemote,
        remoteMeta: meta,
        recent: {
          ...s.recent,
          remotePaths: s.recent.remotePaths.map((r) => (r.remote === oldName ? { ...r, remote: newName } : r)),
        },
      };
    });
  }

  forgetRemote(name: string): void {
    this.update((s) => {
      const meta = { ...s.remoteMeta };
      delete meta[name];
      return {
        ...s,
        defaultRemote: s.defaultRemote === name ? undefined : s.defaultRemote,
        remoteMeta: meta,
        recent: { ...s.recent, remotePaths: s.recent.remotePaths.filter((r) => r.remote !== name) },
      };
    });
  }
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
