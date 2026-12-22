import chalk from 'chalk';
import Table from 'cli-table3';
import { c } from './theme.ts';

export interface TableStyle {
  aligns?: Array<'left' | 'right'>;
  /** Plain +---+ borders, for output that goes through a pipe or into a file. */
  ascii?: boolean;
  /** False when every cell already fits on one line. */
  wrap?: boolean;
}

const ASCII_BORDERS = {
  top: '-',
  'top-mid': '+',
  'top-left': '+',
  'top-right': '+',
  bottom: '-',
  'bottom-mid': '+',
  'bottom-left': '+',
  'bottom-right': '+',
  left: '|',
  'left-mid': '+',
  mid: '-',
  'mid-mid': '+',
  right: '|',
  'right-mid': '+',
  middle: '|',
};

/** A compact, consistently styled table. */
export function makeTable(head: string[], colWidths?: Array<number | null>, look: TableStyle = {}): Table.Table {
  return new Table({
    head: head.map((h) => c.bold(h)),
    style: { head: [], border: chalk.level > 0 ? ['gray'] : [], compact: true },
    wordWrap: look.wrap ?? true,
    wrapOnWordBoundary: false,
    ...(colWidths ? { colWidths } : {}),
    ...(look.aligns ? { colAligns: look.aligns } : {}),
    chars: look.ascii
      ? ASCII_BORDERS
      : {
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
