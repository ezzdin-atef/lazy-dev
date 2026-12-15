// Full-screen file picker for a terminal: a folder tree with checkboxes.
//
//   up/down (j/k)   move            space    select / deselect file or whole folder
//   right (l)       open folder     a / n    select all / none   (only filtered files
//   left (h)        close / parent  i        invert               when a filter is set)
//   e / c           open / close all folders
//   /               filter by text  esc      clear the filter
//   enter           done            q        cancel

import { formatBytes, formatCount, formatDate } from '#shared/utils/format.ts';
import { shorten } from './file-progress.ts';
import { c } from './theme.ts';
import { TreeState, type TreeItem, type TreeNode } from './tree-state.ts';

const KEYS: Record<string, string> = {
  '\x1b[A': 'up',
  '\x1bOA': 'up',
  k: 'up',
  '\x1b[B': 'down',
  '\x1bOB': 'down',
  j: 'down',
  '\x1b[C': 'right',
  '\x1bOC': 'right',
  l: 'right',
  '\x1b[D': 'left',
  '\x1bOD': 'left',
  h: 'left',
  '\x1b[5~': 'pgup',
  '\x1b[6~': 'pgdn',
  '\x1b[H': 'home',
  '\x1b[1~': 'home',
  '\x1bOH': 'home',
  g: 'home',
  '\x1b[F': 'end',
  '\x1b[4~': 'end',
  '\x1bOF': 'end',
  G: 'end',
  ' ': 'toggle',
  '\r': 'enter',
  '\n': 'enter',
  a: 'all',
  n: 'none',
  i: 'invert',
  e: 'expand',
  c: 'collapse',
  '/': 'filter',
  q: 'quit',
  '\x1b': 'esc',
  '\x03': 'ctrlc',
};

// Split a chunk of raw input into keys (escape sequences stay whole).
function splitKeys(chunk: string): string[] {
  return chunk.match(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Za-z]|[\s\S]/gu) ?? [];
}

const pad = (s: string, n: number): string => (s.length >= n ? s.slice(0, n) : s.padEnd(n));

function checkbox(node: TreeNode, st: TreeState): string {
  if (!node.dir) return st.isSelected(node) ? c.ok('[x]') : c.dim('[ ]');
  if (node.selectedFiles === 0) return c.dim('[ ]');
  return node.selectedFiles === node.files ? c.ok('[x]') : c.warn('[~]');
}

interface Screen {
  title: string;
  subtitle?: string | undefined;
  /** The filter is being typed. */
  editing: boolean;
}

function render(st: TreeState, { title, subtitle, editing }: Screen): void {
  const cols = Math.max(50, (process.stdout.columns || 100) - 1);
  const rowsAvail = Math.max(5, (process.stdout.rows || 24) - 6);
  if (st.cursor < st.top) st.top = st.cursor;
  if (st.cursor >= st.top + rowsAvail) st.top = st.cursor - rowsAvail + 1;
  st.top = Math.max(0, Math.min(st.top, Math.max(0, st.rows.length - rowsAvail)));
  st.page = rowsAvail;

  const out: string[] = [];
  out.push(`${c.bold(c.accent(title))}${subtitle ? `  ${c.dim(subtitle)}` : ''}`);
  const filterLine = editing
    ? `${c.accent('/')} ${st.filter}${c.accent('_')}  ${c.dim('enter: apply   esc: clear')}`
    : st.isFiltered
      ? `${c.dim('filter:')} ${c.bold(st.filter)}  ${c.dim(`${formatCount(st.matchCount)} matching   a/n/i act on these   esc: clear`)}`
      : c.dim('space select   right/left open/close   a all   n none   i invert   / filter   enter done   q cancel');
  out.push(filterLine);
  out.push(c.dim('-'.repeat(cols)));

  const RIGHT = 32;
  const view = st.rows.slice(st.top, st.top + rowsAvail);
  for (let i = 0; i < view.length; i++) {
    const n = view[i]!;
    const here = st.top + i === st.cursor;
    const indent = '  '.repeat(Math.max(0, n.depth));
    const arrow = n.dir ? (n.open || st.isFiltered ? 'v ' : '> ') : '  ';
    const label = n.dir ? `${n.name}/` : n.name;
    const nameW = Math.max(8, cols - RIGHT - 8 - indent.length);
    const name = pad(shorten(label, nameW), nameW);
    const info = n.dir
      ? `${n.selectedFiles === n.files ? formatCount(n.files) : `${formatCount(n.selectedFiles)}/${formatCount(n.files)}`} files ${formatBytes(n.bytes).padStart(9)}`
      : `${formatBytes(n.size).padStart(9)}  ${n.modified ? formatDate(n.modified) : ''}`;
    const on = n.dir ? n.selectedFiles > 0 : st.isSelected(n);
    let text = `${indent}${c.dim(arrow)}${n.dir ? c.bold(name) : on ? name : c.dim(name)}`;
    text = `${here ? c.accent('>') : ' '} ${checkbox(n, st)} ${text} ${c.dim(info.padStart(RIGHT))}`;
    out.push(here ? `\x1b[7m${text.replace(/\x1b\[(?:2|22)m/g, '')}\x1b[27m` : text);
  }
  if (!st.rows.length) out.push(c.warn('  Nothing matches the filter.'));
  while (out.length < rowsAvail + 3) out.push('');

  const r = st.root;
  const pos = st.rows.length > rowsAvail ? c.dim(`  ${st.cursor + 1}/${st.rows.length}`) : '';
  out.push(c.dim('-'.repeat(cols)));
  out.push(
    `${c.bold('Selected')} ${c.ok(formatCount(r.selectedFiles))} / ${formatCount(r.files)} files, ` +
      `${c.ok(formatBytes(r.selectedBytes))} / ${formatBytes(r.bytes)}${pos}`,
  );
  process.stdout.write('\x1b[H' + out.map((l) => `${l}\x1b[K`).join('\n') + '\x1b[J');
}

/** Resolves to the positions of the chosen items, or null when cancelled. */
export function treeSelect(
  items: TreeItem[],
  opts: { title: string; subtitle?: string; selected?: boolean },
): Promise<number[] | null> {
  const { title, subtitle, selected = true } = opts;
  const st = new TreeState(items, { selected });
  const stdin = process.stdin;
  const stdout = process.stdout;
  let editing = false;
  let before = '';
  let done = false;

  return new Promise((resolve) => {
    const draw = (): void => render(st, { title, subtitle, editing });
    const restore = (): void => {
      stdout.write('\x1b[?25h\x1b[?1049l'); // show cursor, leave the alternate screen
    };
    const finish = (value: number[] | null): void => {
      done = true;
      stdin.off('data', onData);
      stdout.off('resize', draw);
      process.off('exit', restore);
      stdin.setRawMode(false);
      stdin.pause();
      restore();
      resolve(value);
    };

    const onKey = (raw: string): void => {
      if (editing) {
        if (raw === '\r' || raw === '\n') editing = false;
        else if (raw === '\x1b') {
          editing = false;
          st.setFilter(before);
        } else if (raw === '\x03') return finish(null);
        else if (raw === '\b' || raw === '\x7f') st.setFilter(st.filter.slice(0, -1));
        else if (raw.length === 1 && raw >= ' ') st.setFilter(st.filter + raw);
        if (!editing && !st.filter.trim()) st.setFilter('');
        return;
      }
      switch (KEYS[raw]) {
        case 'up':
          return st.move(-1);
        case 'down':
          return st.move(1);
        case 'pgup':
          return st.move(-st.page);
        case 'pgdn':
          return st.move(st.page);
        case 'home':
          return st.move(-Infinity);
        case 'end':
          return st.move(Infinity);
        case 'right':
          return st.right();
        case 'left':
          return st.left();
        case 'toggle':
          if (st.current) st.toggle(st.current);
          return;
        case 'all':
          return st.selectAll(true);
        case 'none':
          return st.selectAll(false);
        case 'invert':
          return st.invert();
        case 'expand':
          return st.openAll(true);
        case 'collapse':
          return st.openAll(false);
        case 'filter':
          editing = true;
          before = st.filter;
          return;
        case 'esc':
          if (st.isFiltered) st.setFilter('');
          return;
        case 'enter':
          return finish(st.selectedIndexes());
        case 'quit':
          return finish(null);
        case 'ctrlc':
          return finish(null);
      }
    };
    const onData = (chunk: string): void => {
      for (const key of splitKeys(chunk)) {
        onKey(key);
        if (done) return;
      }
      draw();
    };

    stdout.write('\x1b[?1049h\x1b[?25l'); // alternate screen, hide cursor
    process.once('exit', restore);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
    stdout.on('resize', draw);
    draw();
  });
}
