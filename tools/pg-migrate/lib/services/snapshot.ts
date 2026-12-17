import type pg from 'pg';
import { out } from '#shared/ui/theme.ts';

/** Start a read-only transaction and share its snapshot with other connections. Null when the server cannot. */
export async function startSnapshot(client: pg.Client): Promise<string | null> {
  const begin = 'BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY';
  await client.query(begin);
  try {
    return (await client.query<{ id: string }>('select pg_export_snapshot() as id')).rows[0]!.id;
  } catch (err) {
    out.warn(`Cannot share a snapshot (${(err as Error).message}); rows written during the copy may be missed`);
    await client.query('ROLLBACK');
    await client.query(begin);
    return null;
  }
}
