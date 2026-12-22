import { makeTable } from '#shared/ui/table.ts';
import { c } from '#shared/ui/theme.ts';
import { displayWidth, truncate } from '#shared/utils/format.ts';

// Turns rows into tables that fit the terminal. No prompts here, so it is easy to test.

export type Row = Record<string, string | null>;

export interface ViewStyle {
  /** Only ASCII borders and symbols, for pipes and files. */
  ascii?: boolean;
  /** Columns to line up on the right. */
  numeric?: Set<string>;
  /** What to do about columns that do not fit. */
  moreHint?: string;
}

/** Borders and padding around each cell. */
const CELL_EXTRA = 3;
const MAX_COLUMN = 40;
const MIN_COLUMN = 6;
/** Values up to this long are shown in full when there is room: a UUID, a date with its time zone. */
const FULL_VALUE = 36;
/** Longer text starts at this width, so that more columns fit. */
const LONG_TEXT = 24;

// Control characters in the data could move the cursor or change colors.
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g;

/** Invisible marks that switch the text direction (common around Arabic) or have no width: they move the borders. */
const INVISIBLE = /[\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
/** Fractions of a second only make a table wider. Records and the other formats keep them. */
const FRACTION = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\.\d+/;

/** One line per value: NULL is marked, line breaks and tabs are shown as symbols. */
export function cellText(value: string | null, ascii = false): string {
  if (value === null) return c.dim('NULL');
  if (value === '') return c.dim("''");
  return value
    .replace(/\r?\n/g, ascii ? '\\n' : '↵')
    .replace(/\t/g, ascii ? '\\t' : '→')
    .replace(INVISIBLE, '')
    .replace(FRACTION, '$1')
    .replace(CONTROL, '?');
}

/** Cut to a width, marked with "…", or "~" in ASCII. */
function cut(text: string, width: number, ascii = false): string {
  const short = truncate(text, width);
  return ascii && short !== text ? short.replace(/…$/, '~') : short;
}

export interface Layout {
  /** The columns that fit, in table order. */
  columns: string[];
  widths: number[];
  /** Columns left out for lack of room. */
  hidden: number;
}

/** Which columns fit in `width`, and how wide each is. The first column always shows. */
export function fitColumns(columns: string[], rows: Row[], width: number, numberWidth: number, ascii = false): Layout {
  let room = width - 1 - (numberWidth + CELL_EXTRA);
  const natural = columns.map((name) =>
    rows.reduce(
      (most, row) => Math.min(MAX_COLUMN, Math.max(most, displayWidth(cellText(row[name] ?? null, ascii)))),
      Math.min(MAX_COLUMN, displayWidth(name)),
    ),
  );
  const picked: number[] = [];
  const widths: number[] = [];
  for (const [i, w] of natural.entries()) {
    let fit = w <= FULL_VALUE ? w : LONG_TEXT;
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

/** Numbers and booleans stand out from text. */
function paint(text: string, value: string | null, numeric: boolean): string {
  if (value === null || value === '') return text;
  if (numeric) return c.accent(text);
  if (value === 'true') return c.ok(text);
  if (value === 'false') return c.err(text);
  return text;
}

/** A page of rows, numbered from `firstNumber`. */
export function renderRows(
  columns: string[],
  rows: Row[],
  firstNumber: number,
  width: number,
  style: ViewStyle = {},
): string {
  const { ascii = false, moreHint = 'change the format, open a row, or pick the columns to show' } = style;
  const numberWidth = String(firstNumber + Math.max(rows.length - 1, 0)).length;
  const layout = fitColumns(columns, rows, width, numberWidth, ascii);
  const text = drawTable(layout, rows, firstNumber, numberWidth, style);
  if (!layout.hidden) return text;
  const left = columns.slice(-layout.hidden).join(', ');
  return [
    text,
    c.dim(cut(`+${layout.hidden} more columns: ${moreHint}`, width, ascii)),
    c.dim(cut(`  ${cellText(left, ascii)}`, width, ascii)),
  ].join('\n');
}

/** Every column: those that do not fit continue in another table below, with the same row numbers. */
export function renderWide(
  columns: string[],
  rows: Row[],
  firstNumber: number,
  width: number,
  style: ViewStyle = {},
): string {
  const numberWidth = String(firstNumber + Math.max(rows.length - 1, 0)).length;
  const parts: string[] = [];
  for (let left = columns; left.length;) {
    const layout = fitColumns(left, rows, width, numberWidth, style.ascii);
    parts.push(drawTable(layout, rows, firstNumber, numberWidth, style));
    left = left.slice(layout.columns.length);
  }
  return parts.join('\n');
}

function drawTable(
  layout: Layout,
  rows: Row[],
  firstNumber: number,
  numberWidth: number,
  { ascii = false, numeric = new Set() }: ViewStyle,
): string {
  const table = makeTable(
    [c.dim('#'), ...layout.columns.map((name, j) => cut(cellText(name, ascii), layout.widths[j]!, ascii))],
    [numberWidth + 2, ...layout.widths.map((w) => w + 2)],
    { ascii, wrap: false, aligns: ['right', ...layout.columns.map((name) => (numeric.has(name) ? 'right' : 'left'))] },
  );
  for (const [n, row] of rows.entries())
    table.push([
      c.dim(String(firstNumber + n)),
      ...layout.columns.map((name, j) => {
        const value = row[name] ?? null;
        return paint(cut(cellText(value, ascii), layout.widths[j]!, ascii), value, numeric.has(name));
      }),
    ]);
  return table.toString();
}

/** Indent JSON objects and lists, unless reading them would change a value (e.g. a very long number). */
export function prettyJson(value: string): string {
  if (!/^\s*[[{]/.test(value)) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    const same = JSON.stringify(parsed).replace(/\s/g, '') === value.replace(/\s/g, '');
    return same ? JSON.stringify(parsed, null, 2) : value;
  } catch {
    return value;
  }
}

/** Stands in for the spaces a line starts with: the table library would trim them. */
const INDENT = '\uE000';

/** Every column of one row, values wrapped instead of cut. */
export function renderRecord(row: Row, columns: string[], width: number, ascii = false): string {
  const longest = Math.max(...columns.map((name) => displayWidth(name)));
  const keyWidth = Math.min(30, longest, Math.max(MIN_COLUMN, Math.floor(width / 3)));
  const valueWidth = Math.max(MIN_COLUMN, width - keyWidth - 7);
  const table = makeTable([], [keyWidth + 2, valueWidth + 2], { ascii });
  for (const name of columns) {
    const value = row[name] ?? null;
    const text = value
      ? prettyJson(value)
          .replace(/\r\n/g, '\n')
          .replace(/\t/g, '  ')
          .replace(INVISIBLE, '')
          .replace(CONTROL, '?')
          .replace(/^ +/gm, (spaces) => INDENT.repeat(spaces.length))
      : cellText(value);
    table.push([c.dim(cut(cellText(name, ascii), keyWidth, ascii)), text]);
  }
  return table.toString().replaceAll(INDENT, ' ');
}

/** A page of rows, one block each. */
export function renderRecords(
  columns: string[],
  rows: Row[],
  firstNumber: number,
  width: number,
  ascii = false,
): string {
  return rows
    .map((row, n) => `${c.bold(`Row ${firstNumber + n}`)}\n${renderRecord(row, columns, width, ascii)}`)
    .join('\n\n');
}

/** NULL is empty and empty text is "", so they can be told apart. */
export function renderCsv(columns: string[], rows: Row[]): string {
  const field = (value: string | null): string => {
    if (value === null) return '';
    return value === '' || /[",\r\n]|^\s|\s$/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  };
  return [columns, ...rows.map((row) => columns.map((name) => row[name] ?? null))]
    .map((line) => line.map(field).join(','))
    .join('\n');
}

export function renderMarkdown(columns: string[], rows: Row[], numeric: Set<string> = new Set()): string {
  const field = (value: string | null): string =>
    value === null ? 'NULL' : value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  const line = (cells: string[]): string => `| ${cells.join(' | ')} |`;
  return [
    line(columns.map(field)),
    line(columns.map((name) => (numeric.has(name) ? '---:' : '---'))),
    ...rows.map((row) => line(columns.map((name) => field(row[name] ?? null)))),
  ].join('\n');
}
