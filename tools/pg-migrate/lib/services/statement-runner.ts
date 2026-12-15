import type pg from 'pg';
import { c, out } from '#shared/ui/theme.ts';
import { formatCount } from '#shared/utils/format.ts';
import type { Statement } from './migration-plan.ts';

export interface Failure {
  step: string;
  name: string;
  error: string;
  /** Missing for failed data copies. */
  sql?: string;
}

/** Announce a step of the migration. */
export function printStep(title: string, count?: number): void {
  out.heading(count === undefined ? title : `${title} ${c.dim(`(${formatCount(count)})`)}`);
}

/** Runs the statements of each step. A failure is recorded and the migration goes on. */
export class StatementRunner {
  readonly failures: Failure[] = [];

  /** `retry`: the statements may depend on each other, so repeat the failed ones while that makes progress. */
  async run(client: pg.Client, step: string, statements: Statement[], opts: { retry?: boolean } = {}): Promise<void> {
    if (!statements.length) return;
    printStep(step, statements.length);
    let pending = statements;
    let failed: Failure[];
    for (;;) {
      failed = [];
      const again: Statement[] = [];
      for (const statement of pending) {
        try {
          await client.query(statement.sql);
        } catch (err) {
          failed.push({ step, ...statement, error: (err as Error).message });
          again.push(statement);
        }
      }
      if (!opts.retry || !again.length || again.length === pending.length) break;
      pending = again;
    }
    for (const f of failed) out.warn(`${f.name}: ${f.error}`);
    this.failures.push(...failed);
    const summary = `${statements.length - failed.length}/${statements.length} done`;
    if (failed.length) out.warn(summary);
    else out.success(summary);
  }
}
