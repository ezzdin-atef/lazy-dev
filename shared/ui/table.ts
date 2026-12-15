import chalk from 'chalk';
import Table from 'cli-table3';
import { c } from './theme.ts';

/** A compact, consistently styled table. */
export function makeTable(head: string[], colWidths?: Array<number | null>): Table.Table {
  return new Table({
    head: head.map((h) => c.bold(h)),
    style: { head: [], border: chalk.level > 0 ? ['gray'] : [], compact: true },
    wordWrap: true,
    wrapOnWordBoundary: false,
    ...(colWidths ? { colWidths } : {}),
    chars: {
      top: '─',
      'top-mid': '┬',
      'top-left': '╭',
      'top-right': '╮',
      bottom: '─',
      'bottom-mid': '┴',
      'bottom-left': '╰',
      'bottom-right': '╯',
      left: '│',
      'left-mid': '├',
      mid: '─',
      'mid-mid': '┼',
      right: '│',
      'right-mid': '┤',
      middle: '│',
    },
  });
}

/** Two-column key/value table used for summaries and details. */
export function keyValueTable(rows: Array<[string, string]>): string {
  const t = makeTable([]);
  for (const [k, v] of rows) t.push([c.dim(k), v]);
  return t.toString();
}
