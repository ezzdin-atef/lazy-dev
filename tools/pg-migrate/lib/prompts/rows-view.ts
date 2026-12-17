import { makeTable } from '#shared/ui/table.ts';
import { c } from '#shared/ui/theme.ts';
import { displayWidth, truncate } from '#shared/utils/format.ts';

// Turns rows into tables that fit the terminal. No prompts here, so it is easy to test.

export type Row = Record<string, string | null>;

/** Borders and padding around each cell. */
const CELL_EXTRA = 3;
const MAX_COLUMN = 40;
const MIN_COLUMN = 6;

/** One line per value: NULL is marked, line breaks and tabs are shown as symbols. */
export function cellText(value: string | null): string {
  if (value === null) return c.dim('NULL');
  if (value === '') return c.dim("''");
  return value.replace(/\r?\n/g, '↵').replace(/\t/g, '→');
}

export interface Layout {
  /** The columns that fit, in table order. */
  columns: string[];
  widths: number[];
  /** Columns left out for lack of room. */
  hidden: number;
}

/** Which columns fit in `width`, and how wide each is. The first column always shows. */
export function fitColumns(columns: string[], rows: Row[], width: number, numberWidth: number): Layout {
  let room = width - 1 - (numberWidth + CELL_EXTRA);
  const natural = columns.map((name) =>
    Math.min(MAX_COLUMN, Math.max(displayWidth(name), ...rows.map((row) => displayWidth(cellText(row[name] ?? null))))),
  );
  const picked: number[] = [];
  const widths: number[] = [];
  for (const [i, w] of natural.entries()) {
    let fit = Math.max(MIN_COLUMN, Math.min(w, 24));
    // More columns beat wider ones: squeeze in one that still has room for a readable start.
    if (picked.length && fit + CELL_EXTRA > room) fit = Math.min(fit, room - CELL_EXTRA);
    if (picked.length && fit < Math.min(10, w)) break;
    picked.push(i);
    widths.push(fit);
    room -= fit + CELL_EXTRA;
  }
  // Give what is left to the columns that were cut short.
  for (let changed = true; room > 0 && changed;) {
    changed = false;
    for (const [j, i] of picked.entries()) {
      if (room <= 0) break;
      if (widths[j]! < natural[i]!) {
        widths[j]!++;
        room--;
        changed = true;
      }
    }
  }
  // A single very wide column on a narrow terminal.
  if (room < 0) widths[0] = Math.max(MIN_COLUMN, widths[0]! + room);
  return { columns: picked.map((i) => columns[i]!), widths, hidden: columns.length - picked.length };
}

/** A page of rows, numbered from `firstNumber`. */
export function renderRows(columns: string[], rows: Row[], firstNumber: number, width: number): string {
  const numberWidth = String(firstNumber + Math.max(rows.length - 1, 0)).length;
  const layout = fitColumns(columns, rows, width, numberWidth);
  const table = makeTable(
    [c.dim('#'), ...layout.columns.map((name, j) => truncate(name, layout.widths[j]!))],
    [numberWidth + 2, ...layout.widths.map((w) => w + 2)],
  );
  for (const [n, row] of rows.entries())
    table.push([
      c.dim(String(firstNumber + n)),
      ...layout.columns.map((name, j) => truncate(cellText(row[name] ?? null), layout.widths[j]!)),
    ]);
  const more = layout.hidden
    ? `\n${c.dim(truncate(`+${layout.hidden} more columns: open a row, or pick the columns to show`, width))}`
    : '';
  return table.toString() + more;
}

/** Every column of one row, values wrapped instead of cut. */
export function renderRecord(row: Row, columns: string[], width: number): string {
  const keyWidth = Math.min(30, Math.max(...columns.map((name) => displayWidth(name))));
  const valueWidth = Math.max(20, width - keyWidth - 8);
  const table = makeTable([], [keyWidth + 2, valueWidth + 2]);
  for (const name of columns) {
    const value = row[name] ?? null;
    table.push([c.dim(truncate(name, keyWidth)), value === null ? c.dim('NULL') : value]);
  }
  return table.toString();
}
