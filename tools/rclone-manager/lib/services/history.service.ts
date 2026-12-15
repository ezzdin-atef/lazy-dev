import crypto from 'node:crypto';
import path from 'node:path';
import { JsonStore } from '#shared/storage/json-store.ts';
import { historyFileSchema, type HistoryEntry, type TransferStatus } from '../schemas/history.schema.ts';

export interface HistoryFilter {
  text?: string;
  remote?: string;
  status?: TransferStatus;
}

/** Local transfer history. Entries only hold paths, sizes and options — never credentials. */
export class HistoryService {
  private readonly store: JsonStore<typeof historyFileSchema>;

  private readonly retention: () => { maxEntries: number; maxDays: number };

  constructor(dataDir: string, retention: () => { maxEntries: number; maxDays: number }) {
    this.retention = retention;
    this.store = new JsonStore(path.join(dataDir, 'history.json'), historyFileSchema, () => ({ entries: [] }));
  }

  static newId(): string {
    return crypto.randomBytes(4).toString('hex');
  }

  list(filter: HistoryFilter = {}): HistoryEntry[] {
    const text = filter.text?.toLowerCase();
    return this.store
      .read()
      .entries.filter((e) => (filter.remote ? e.remote === filter.remote : true))
      .filter((e) => (filter.status ? e.status === filter.status : true))
      .filter((e) =>
        text
          ? [e.id, e.remote, e.source, e.destination, e.status, e.direction, e.profile ?? '', e.error ?? '']
              .join(' ')
              .toLowerCase()
              .includes(text)
          : true,
      )
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  get(id: string): HistoryEntry | undefined {
    return this.store.read().entries.find((e) => e.id === id);
  }

  add(entry: HistoryEntry): void {
    const { maxEntries, maxDays } = this.retention();
    const cutoff = Date.now() - maxDays * 86_400_000;
    this.store.update((file) => ({
      ...file,
      entries: [entry, ...file.entries]
        .filter((e) => new Date(e.startedAt).getTime() >= cutoff)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, maxEntries),
    }));
  }

  remotes(): string[] {
    return [...new Set(this.store.read().entries.map((e) => e.remote))].sort();
  }

  clear(): number {
    const count = this.store.read().entries.length;
    this.store.write({ version: 1, entries: [] });
    return count;
  }
}
