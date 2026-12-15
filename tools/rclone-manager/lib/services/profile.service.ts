import crypto from 'node:crypto';
import path from 'node:path';
import { JsonStore } from '#shared/storage/json-store.ts';
import { profilesFileSchema, type Profile } from '../schemas/history.schema.ts';
import type { TransferSpec } from '../schemas/transfer.schema.ts';
import { AppError } from '#shared/errors.ts';

/** Saved, repeatable transfers ("Deploy Web UAT"). */
export class ProfileService {
  private readonly store: JsonStore<typeof profilesFileSchema>;

  constructor(configDir: string) {
    this.store = new JsonStore(path.join(configDir, 'profiles.json'), profilesFileSchema, () => ({ profiles: [] }));
  }

  list(): Profile[] {
    return [...this.store.read().profiles].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Most recently used first, for quick access. */
  recent(max: number): Profile[] {
    const used = (p: Profile) => p.lastRunAt ?? p.createdAt;
    return this.list()
      .sort((a, b) => used(b).localeCompare(used(a)))
      .slice(0, max);
  }

  /** Whether a transfer with the same source and destination is already saved. */
  hasSpec(spec: TransferSpec): boolean {
    const ends = (s: TransferSpec) =>
      JSON.stringify([s.direction, s.remote, s.sourceBase, s.entries.map((e) => e.name).sort(), s.destination]);
    return this.list().some((p) => ends(p.spec) === ends(spec));
  }

  find(name: string): Profile | undefined {
    const lower = name.trim().toLowerCase();
    const all = this.store.read().profiles;
    return all.find((p) => p.id === name) ?? all.find((p) => p.name.toLowerCase() === lower);
  }

  require(name: string): Profile {
    const p = this.find(name);
    if (!p) {
      const names = this.list().map((x) => `"${x.name}"`);
      throw new AppError('INVALID_INPUT', `No saved profile named "${name}"`, {
        hint: names.length
          ? `Saved profiles: ${names.join(', ')}`
          : 'Create one from a transfer review screen or the Profiles menu.',
      });
    }
    return p;
  }

  nameTaken(name: string, exceptId?: string): boolean {
    const lower = name.trim().toLowerCase();
    return this.store.read().profiles.some((p) => p.name.toLowerCase() === lower && p.id !== exceptId);
  }

  create(name: string, spec: TransferSpec): Profile {
    if (this.nameTaken(name)) throw new AppError('INVALID_INPUT', `A profile named "${name}" already exists`);
    const now = new Date().toISOString();
    const profile: Profile = {
      id: crypto.randomBytes(4).toString('hex'),
      name: name.trim(),
      spec,
      createdAt: now,
      updatedAt: now,
    };
    this.store.update((f) => ({ ...f, profiles: [...f.profiles, profile] }));
    return profile;
  }

  update(id: string, patch: Partial<Pick<Profile, 'name' | 'spec' | 'lastRunAt'>>): Profile {
    if (patch.name && this.nameTaken(patch.name, id)) {
      throw new AppError('INVALID_INPUT', `A profile named "${patch.name}" already exists`);
    }
    let updated: Profile | undefined;
    this.store.update((f) => ({
      ...f,
      profiles: f.profiles.map((p) => {
        if (p.id !== id) return p;
        updated = {
          ...p,
          ...patch,
          updatedAt: patch.lastRunAt && !patch.name && !patch.spec ? p.updatedAt : new Date().toISOString(),
        };
        return updated;
      }),
    }));
    if (!updated) throw new AppError('INVALID_INPUT', 'Profile not found');
    return updated;
  }

  duplicate(id: string): Profile {
    const src = this.store.read().profiles.find((p) => p.id === id);
    if (!src) throw new AppError('INVALID_INPUT', 'Profile not found');
    let name = `${src.name} (copy)`;
    for (let n = 2; this.nameTaken(name); n++) name = `${src.name} (copy ${n})`;
    return this.create(name, structuredClone(src.spec));
  }

  delete(id: string): void {
    this.store.update((f) => ({ ...f, profiles: f.profiles.filter((p) => p.id !== id) }));
  }

  renameRemote(oldName: string, newName: string): number {
    let count = 0;
    this.store.update((f) => ({
      ...f,
      profiles: f.profiles.map((p) => {
        if (p.spec.remote !== oldName) return p;
        count++;
        return { ...p, spec: { ...p.spec, remote: newName } };
      }),
    }));
    return count;
  }
}
