import fs from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import { AppError } from '../utils/errors.ts';

/**
 * A small JSON file store validated by a Zod schema. Writes are atomic (temp file + rename),
 * so a crash never leaves a half written file. Invalid files are backed up and replaced by defaults.
 */
export class JsonStore<S extends z.ZodType> {
  readonly file: string;
  private readonly schema: S;
  private readonly fallback: () => z.input<S>;

  constructor(file: string, schema: S, fallback: () => z.input<S>) {
    this.file = file;
    this.schema = schema;
    this.fallback = fallback;
  }

  read(): z.output<S> {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.schema.parse(this.fallback());
      this.backupBroken();
      return this.schema.parse(this.fallback());
    }
    const parsed = this.schema.safeParse(raw);
    if (parsed.success) return parsed.data;
    this.backupBroken();
    return this.schema.parse(this.fallback());
  }

  write(value: z.input<S>): z.output<S> {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      throw new AppError('INVALID_CONFIG', `Refusing to save invalid data to ${path.basename(this.file)}`, {
        detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n'),
      });
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(parsed.data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return parsed.data;
  }

  update(fn: (current: z.output<S>) => z.input<S>): z.output<S> {
    return this.write(fn(this.read()));
  }

  private backupBroken(): void {
    try {
      fs.renameSync(this.file, `${this.file}.broken-${Date.now()}`);
    } catch {
      /* ignore */
    }
  }
}
