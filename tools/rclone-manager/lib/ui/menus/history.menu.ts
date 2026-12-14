import type { AppContext } from '../../app/context.ts';
import type { HistoryEntry, TransferStatus } from '../../schemas/history.schema.ts';
import type { HistoryFilter } from '../../services/history.service.ts';
import { formatBytes, formatDate, formatDuration, formatSpeed, truncateStart } from '../../utils/format.ts';
import { reviewAndRun } from '../../workflows/run-transfer.ts';
import { keyValueTable, makeTable } from '../components/table.ts';
import { c, icon, out } from '../components/theme.ts';
import { ask, choose, confirmDangerous, pause, searchChoose, type Choice } from '../prompts/common.ts';

export function statusText(s: TransferStatus): string {
  switch (s) {
    case 'success':
      return c.ok('success');
    case 'failed':
      return c.err('failed');
    case 'partial':
      return c.warn('partial');
    case 'cancelled':
      return c.dim('cancelled');
  }
}

export function historyTable(entries: HistoryEntry[]): string {
  const cols = process.stdout.columns || 120;
  const pathW = Math.max(16, Math.floor((cols - 80) / 2));
  const t = makeTable(['ID', 'When', 'Dir', 'Remote', 'Source', 'Destination', 'Size', 'Speed', 'Status']);
  for (const e of entries) {
    t.push([
      c.dim(e.id),
      formatDate(e.startedAt),
      e.direction === 'upload' ? '↑' : '↓',
      e.remote,
      truncateStart(e.source, pathW),
      truncateStart(e.destination, pathW),
      formatBytes(e.bytes),
      formatSpeed(e.avgSpeed),
      statusText(e.status),
    ]);
  }
  return t.toString();
}

function details(e: HistoryEntry): string {
  return keyValueTable([
    ['Transfer ID', e.id],
    ['Direction', e.direction],
    ['Remote', e.remote],
    ['Source', e.source],
    ['Destination', e.destination],
    ['Started', formatDate(e.startedAt)],
    ['Ended', formatDate(e.endedAt)],
    ['Duration', formatDuration(e.durationMs)],
    ['Transferred', `${formatBytes(e.bytes)} in ${e.files} file(s)`],
    ['Average speed', formatSpeed(e.avgSpeed)],
    ['Preset', `${e.spec.options.preset} (${e.spec.options.streams} streams · ${e.spec.options.transfers} files)`],
    ['Status', statusText(e.status)],
    ...(e.profile ? [['Profile', e.profile] as [string, string]] : []),
    ...(e.error ? [['Error', c.err(e.error)] as [string, string]] : []),
  ]);
}

export async function historyMenu(ctx: AppContext): Promise<void> {
  let filter: HistoryFilter = {};
  for (;;) {
    const entries = ctx.history.list(filter);
    const desc = [filter.text && `"${filter.text}"`, filter.remote, filter.status].filter(Boolean).join(', ');
    out.heading(`${icon.history} Transfer history ${c.dim(`(${entries.length}${desc ? ` matching ${desc}` : ''})`)}`);
    if (entries.length) out.line(historyTable(entries.slice(0, 15)));
    if (entries.length > 15)
      out.line(c.dim(`  …and ${entries.length - 15} older. Use search or filters to narrow down.`));

    const items: Array<Choice<string>> = entries.map((e) => ({
      name: `${e.direction === 'upload' ? '↑' : '↓'} ${formatDate(e.startedAt)}  ${e.remote}  ${truncateStart(e.direction === 'upload' ? e.source : e.destination, 40)}  ${statusText(e.status)}`,
      value: e.id,
      keywords: `${e.id} ${e.source} ${e.destination} ${e.status}`,
    }));
    const pick = await searchChoose('Pick a transfer to view, repeat or retry', items, {
      pinned: [
        { name: `${icon.test} Search…`, value: '\u0000search' },
        { name: `${icon.server}Filter by remote`, value: '\u0000remote' },
        { name: `${icon.history} Filter by status`, value: '\u0000status' },
        ...(desc ? [{ name: `${icon.refresh} Clear filters`, value: '\u0000clear' }] : []),
      ],
      emptyText: 'No transfers recorded yet',
      pinnedBottom: [
        { name: c.err(`${icon.trash}Clear all history`), value: '\u0000wipe' },
        { name: c.dim(`${icon.back} Back`), value: '\u0000back' },
      ],
    });
    switch (pick) {
      case '\u0000back':
        return;
      case '\u0000search':
        filter = { ...filter, text: (await ask('Search for (id, path, remote, error):')) || undefined };
        continue;
      case '\u0000remote': {
        const remotes = ctx.history.remotes();
        const r = await choose('Remote', [
          { name: 'All remotes', value: '' },
          ...remotes.map((x) => ({ name: x, value: x })),
        ]);
        filter = { ...filter, remote: r || undefined };
        continue;
      }
      case '\u0000status': {
        const s = await choose<TransferStatus | ''>('Status', [
          { name: 'Any', value: '' },
          { name: 'Success', value: 'success' },
          { name: 'Failed', value: 'failed' },
          { name: 'Partial', value: 'partial' },
          { name: 'Cancelled', value: 'cancelled' },
        ]);
        filter = { ...filter, status: s || undefined };
        continue;
      }
      case '\u0000clear':
        filter = {};
        continue;
      case '\u0000wipe':
        if (await confirmDangerous('Delete the whole transfer history? (Files are not affected.)', 'clear history')) {
          out.success(`Removed ${ctx.history.clear()} entries.`);
        }
        continue;
    }
    const entry = ctx.history.get(pick);
    if (!entry) continue;
    out.line(details(entry));
    const failed = entry.status === 'failed' || entry.status === 'partial' || entry.status === 'cancelled';
    const action = await choose<string>('What now?', [
      { name: `${icon.refresh} ${failed ? 'Retry this transfer' : 'Repeat this transfer'}`, value: 'repeat' },
      { name: c.dim(`${icon.back} Back`), value: 'back' },
    ]);
    if (action === 'repeat') {
      await reviewAndRun(ctx, entry.spec, entry.profile ? { profile: entry.profile } : {});
      await pause();
    }
  }
}
