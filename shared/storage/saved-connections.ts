import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { AppError } from '#shared/errors.ts';
import { JsonStore } from './json-store.ts';
import { userFolder } from './user-folder.ts';

export interface SavedConnection<T> {
  name: string;
  /** ISO date. */
  lastUsedAt: string;
  settings: T;
}

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Connections the user can pick by name instead of typing them again. Kept in
 * ~/.my-scripts/<folder>/connections.json. Passwords and keys are in that file as plain text.
 */
export class SavedConnections<T> {
  readonly file: string;
  private readonly load: () => Array<SavedConnection<T>>;
  private readonly store: (list: Array<SavedConnection<T>>) => void;

  constructor(folder: string, settings: z.ZodType<T>) {
    this.file = path.join(userFolder(folder), 'connections.json');
    const schema = z.object({
      version: z.literal(1),
      connections: z.array(z.object({ name: z.string().min(1), lastUsedAt: z.string(), settings })),
    });
    const json = new JsonStore(this.file, schema, () => ({ version: 1, connections: [] }) as z.input<typeof schema>);
    this.load = () => json.read().connections as Array<SavedConnection<T>>;
    this.store = (connections) => void json.write({ version: 1, connections } as z.input<typeof schema>);
  }

  /** Last used first. */
  list(): Array<SavedConnection<T>> {
    return this.load().sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  find(name: string): SavedConnection<T> | undefined {
    return this.load().find((item) => sameName(item.name, name));
  }

  /** True when exactly these settings are saved, under any name. */
  has(settings: T): boolean {
    const plain = (value: T): unknown => JSON.parse(JSON.stringify(value)); // drops undefined fields, like the file does
    return this.load().some((item) => isDeepStrictEqual(plain(item.settings), plain(settings)));
  }

  require(name: string): SavedConnection<T> {
    const found = this.find(name);
    if (found) return found;
    const names = this.list().map((item) => item.name);
    throw new AppError('USAGE', `No saved connection named "${name}"`, {
      hint: names.length
        ? `Saved connections: ${names.join(', ')}`
        : 'Nothing is saved yet. Run the tool without options first.',
    });
  }

  /** Add a connection, or replace the one with the same name. Also marks it as the last used one. */
  save(name: string, settings: T, now = new Date()): void {
    const others = this.load().filter((item) => !sameName(item.name, name));
    this.store([...others, { name: name.trim(), lastUsedAt: now.toISOString(), settings }]);
  }

  rename(name: string, newName: string): void {
    this.store(this.load().map((item) => (sameName(item.name, name) ? { ...item, name: newName.trim() } : item)));
  }

  remove(name: string): void {
    this.store(this.load().filter((item) => !sameName(item.name, name)));
  }
}
