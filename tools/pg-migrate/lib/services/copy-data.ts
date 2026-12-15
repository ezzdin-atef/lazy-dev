import { pipeline } from 'node:stream/promises';
import type pg from 'pg';
import copyStreams from 'pg-copy-streams';
import { c, out } from '#shared/ui/theme.ts';
import { formatDuration, pluralize } from '#shared/utils/format.ts';
import { connect, type DbServer } from './connection.ts';
import type { DataTable } from './migration-plan.ts';
import { qualifiedName, quoteLiteral, quoteName } from './sql.ts';
import type { Failure } from './statement-runner.ts';

interface ConnectionPair {
  source: pg.Client;
  target: pg.Client;
}

export interface CopyDataOptions {
  source: DbServer;
  target: DbServer;
  tables: DataTable[];
  /** Tables at the same time. */
  jobs: number;
  /** Every connection reads this snapshot, so the copy is consistent while the source is being written to. */
  snapshot: string | null;
}

/** Stream the rows with COPY, several tables at the same time. Nothing is stored on this computer. */
export async function copyData(opts: CopyDataOptions): Promise<{ rows: number; failures: Failure[] }> {
  const biggestFirst = [...opts.tables].sort((a, b) => b.estimatedRows - a.estimatedRows);
  const waiting = biggestFirst.values();
  const failures: Failure[] = [];
  let finished = 0;
  let rows = 0;
  const counter = (): string => c.dim(`[${++finished}/${biggestFirst.length}]`);

  const worker = async (): Promise<void> => {
    let pair: ConnectionPair | undefined;
    try {
      for (const table of waiting) {
        const label = `${table.schema}.${table.name}`;
        if (!table.columns.length) {
          out.info(`${counter()} ${label}: no columns, skipped`);
          continue;
        }
        const started = Date.now();
        try {
          pair ??= await openPair(opts);
          const copied = await copyTable(pair, table);
          rows += copied;
          out.info(
            `${counter()} ${label}: ${pluralize(copied, 'row')} ${c.dim(`(${formatDuration(Date.now() - started)})`)}`,
          );
        } catch (err) {
          finished++;
          const { message } = err as Error;
          failures.push({ step: 'Copying data', name: `data ${label}`, error: message });
          out.warn(`Copy of ${label} failed: ${message}`);
          await closePair(pair); // the state of a connection is unknown after a failed COPY
          pair = undefined;
        }
      }
    } finally {
      await closePair(pair);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.jobs, biggestFirst.length) }, worker));
  return { rows, failures };
}

async function openPair({ source, target, snapshot }: CopyDataOptions): Promise<ConnectionPair> {
  const from = await connect(source);
  try {
    await from.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    if (snapshot) await from.query(`SET TRANSACTION SNAPSHOT ${quoteLiteral(snapshot)}`);
    const to = await connect(target);
    await to.query('SET synchronous_commit = off');
    return { source: from, target: to };
  } catch (err) {
    await from.end().catch(() => undefined);
    throw err;
  }
}

async function closePair(pair: ConnectionPair | undefined): Promise<void> {
  await pair?.source.end().catch(() => undefined);
  await pair?.target.end().catch(() => undefined);
}

async function copyTable(pair: ConnectionPair, table: DataTable): Promise<number> {
  const columns = table.columns.map(quoteName).join(', ');
  const name = qualifiedName(table.schema, table.name);
  const read = pair.source.query(copyStreams.to(`COPY ${name} (${columns}) TO STDOUT`));
  const write = pair.target.query(copyStreams.from(`COPY ${name} (${columns}) FROM STDIN`));
  await pipeline(read, write);
  return write.rowCount ?? 0;
}
