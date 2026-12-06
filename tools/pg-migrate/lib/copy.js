// Stream table data with COPY ... TO STDOUT -> COPY ... FROM STDIN, several tables in parallel.
// All workers read the same exported snapshot, so the copy is consistent even if the
// source is being written to.

import { pipeline } from 'node:stream/promises';
import copyStreams from 'pg-copy-streams';
import { connect } from './connection.js';
import { c, log, plural, qi, ql, qn } from '../../../shared/util.js';

const { to: copyTo, from: copyFrom } = copyStreams;

export async function copyData({ source, target, tables, jobs, snapshot }) {
  const queue = [...tables].sort((a, b) => b.estRows - a.estRows); // biggest first
  const total = queue.length;
  const failures = [];
  let done = 0;
  let rows = 0;

  async function openPair() {
    const s = await connect(source);
    await s.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    if (snapshot) await s.query(`SET TRANSACTION SNAPSHOT ${ql(snapshot)}`);
    const t = await connect(target);
    await t.query('SET synchronous_commit = off');
    return { s, t };
  }
  const closePair = async (p) => {
    await p?.s.end().catch(() => {});
    await p?.t.end().catch(() => {});
  };

  async function worker() {
    let pair = null;
    try {
      while (queue.length) {
        const tbl = queue.shift();
        const label = `${tbl.schema}.${tbl.name}`;
        if (!tbl.columns.length) {
          log.info(`${c.dim(`[${++done}/${total}]`)} ${label}: no columns, skipped`);
          continue;
        }
        const started = Date.now();
        try {
          pair ??= await openPair();
          const cols = tbl.columns.map(qi).join(', ');
          const name = qn(tbl.schema, tbl.name);
          const out = pair.s.query(copyTo(`COPY ${name} (${cols}) TO STDOUT`));
          const into = pair.t.query(copyFrom(`COPY ${name} (${cols}) FROM STDIN`));
          await pipeline(out, into);
          rows += into.rowCount ?? 0;
          const secs = ((Date.now() - started) / 1000).toFixed(1);
          log.info(`${c.dim(`[${++done}/${total}]`)} ${label}: ${plural(into.rowCount ?? 0, 'row')} ${c.dim(`(${secs}s)`)}`);
        } catch (err) {
          done++;
          failures.push({ phase: 'Copying data', name: `data ${label}`, error: err.message });
          log.warn(`Copy of ${label} failed: ${err.message}`);
          await closePair(pair); // connection state is unknown after a failed COPY
          pair = null;
        }
      }
    } finally {
      await closePair(pair);
    }
  }

  await Promise.all(Array.from({ length: Math.min(jobs, Math.max(total, 1)) }, worker));
  return { failures, rows };
}
