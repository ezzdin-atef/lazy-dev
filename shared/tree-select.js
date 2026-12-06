// Full-screen file picker for a terminal: a folder tree with checkboxes.
//
//   up/down (j/k)   move            space    select / deselect file or whole folder
//   right (l)       open folder     a / n    select all / none   (only filtered files
//   left (h)        close / parent  i        invert               when a filter is set)
//   e / c           open / close all folders
//   /               filter by text  esc      clear the filter
//   enter           done            q        cancel
//
// treeSelect(items) -> Promise<number[] | null>: indexes of the chosen items, or null
// when cancelled. items: [{ path: 'folder/sub/file.ext', size, modified }].

import { shorten } from './progress.js';
import { closePrompts } from './prompt.js';
import { c, fmtBytes, fmtNum } from './util.js';

// ---- tree ----

function newDir(name, parent) {
  return { dir: true, name, parent, depth: parent ? parent.depth + 1 : -1, children: [], sub: new Map(), open: false, files: 0, bytes: 0, sel: 0, selBytes: 0, hits: 0 };
}

export function buildTree(items) {
  const root = newDir('', null);
  root.open = true;
  items.forEach((it, idx) => {
    const parts = it.path.split('/').filter(Boolean);
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.sub.get(part);
      if (!next) {
        next = newDir(part, node);
        node.sub.set(part, next);
        node.children.push(next);
      }
      node = next;
    }
    const file = { dir: false, name: parts.at(-1) ?? it.path, parent: node, depth: node.depth + 1, idx, size: it.size ?? 0, modified: it.modified };
    node.children.push(file);
    for (let d = node; d; d = d.parent) {
      d.files++;
      d.bytes += file.size;
    }
  });
  const sort = (d) => {
    d.children.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true })));
    d.children.forEach((ch) => ch.dir && sort(ch));
    delete d.sub;
  };
  sort(root);
  // A bucket with a single top folder: open it so the user sees files right away.
  for (let d = root; d.children.length === 1 && d.children[0].dir; d = d.children[0]) d.children[0].open = true;
  return root;
}

function* filesUnder(node) {
  for (const ch of node.children) {
    if (ch.dir) yield* filesUnder(ch);
    else yield ch;
  }
}

function* dirsUnder(node) {
  for (const ch of node.children) {
    if (ch.dir) {
      yield ch;
      yield* dirsUnder(ch);
    }
  }
}

// ---- picker state (kept separate from the terminal so it can be tested) ----

export class TreeState {
  constructor(items, { selected = true } = {}) {
    this.root = buildTree(items);
    this.fileNodes = [...filesUnder(this.root)];
    this.sel = new Uint8Array(items.length);
    this.filter = '';
    this.hit = null; // Uint8Array of files matching the filter, or null
    this.cursor = 0;
    this.top = 0;
    if (selected) this.fileNodes.forEach((f) => this.set(f, 1));
    this.refresh();
  }

  set(file, v) {
    if (this.sel[file.idx] === v) return;
    this.sel[file.idx] = v;
    const sign = v ? 1 : -1;
    for (let d = file.parent; d; d = d.parent) {
      d.sel += sign;
      d.selBytes += sign * file.size;
    }
  }

  // Files an action applies to: everything under node, or only the filter hits.
  targets(node = this.root) {
    const all = node.dir ? [...filesUnder(node)] : [node];
    return this.hit ? all.filter((f) => this.hit[f.idx]) : all;
  }

  toggle(node) {
    const files = this.targets(node);
    const allOn = files.every((f) => this.sel[f.idx]);
    files.forEach((f) => this.set(f, allOn ? 0 : 1));
  }

  selectAll(v) {
    this.targets().forEach((f) => this.set(f, v));
  }

  invert() {
    this.targets().forEach((f) => this.set(f, this.sel[f.idx] ? 0 : 1));
  }

  openAll(open) {
    for (const d of dirsUnder(this.root)) d.open = open;
    this.refresh();
  }

  setFilter(text) {
    this.filter = text;
    const needle = text.trim().toLowerCase();
    for (const d of dirsUnder(this.root)) d.hits = 0;
    if (!needle) {
      this.hit = null;
    } else {
      this.hit = new Uint8Array(this.sel.length);
      const full = (f) => {
        const parts = [];
        for (let n = f; n && n.parent; n = n.parent) parts.unshift(n.name);
        return parts.join('/').toLowerCase();
      };
      for (const f of this.fileNodes) {
        if (!full(f).includes(needle)) continue;
        this.hit[f.idx] = 1;
        for (let d = f.parent; d; d = d.parent) d.hits++;
      }
    }
    this.cursor = 0;
    this.top = 0;
    this.refresh();
  }

  // Visible rows: open folders, or with a filter every folder holding a hit.
  refresh() {
    const rows = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (this.hit && (ch.dir ? !ch.hits : !this.hit[ch.idx])) continue;
        rows.push(ch);
        if (ch.dir && (ch.open || this.hit)) walk(ch);
      }
    };
    walk(this.root);
    this.rows = rows;
    this.cursor = Math.max(0, Math.min(this.cursor, rows.length - 1));
  }

  get current() {
    return this.rows[this.cursor];
  }

  move(delta) {
    this.cursor = Math.max(0, Math.min(this.rows.length - 1, this.cursor + delta));
  }

  right() {
    const n = this.current;
    if (!n?.dir) return;
    if (!n.open && !this.hit) {
      n.open = true;
      this.refresh();
    } else if (n.children.length) {
      this.move(1);
    }
  }

  left() {
    const n = this.current;
    if (!n) return;
    if (n.dir && n.open && !this.hit) {
      n.open = false;
      this.refresh();
      return;
    }
    const i = this.rows.indexOf(n.parent);
    if (i >= 0) this.cursor = i;
  }

  selectedIndexes() {
    const out = [];
    this.sel.forEach((v, i) => v && out.push(i));
    return out;
  }
}

// ---- terminal ----

const KEYS = {
  '\x1b[A': 'up', '\x1bOA': 'up', k: 'up',
  '\x1b[B': 'down', '\x1bOB': 'down', j: 'down',
  '\x1b[C': 'right', '\x1bOC': 'right', l: 'right',
  '\x1b[D': 'left', '\x1bOD': 'left', h: 'left',
  '\x1b[5~': 'pgup', '\x1b[6~': 'pgdn',
  '\x1b[H': 'home', '\x1b[1~': 'home', '\x1bOH': 'home', g: 'home',
  '\x1b[F': 'end', '\x1b[4~': 'end', '\x1bOF': 'end', G: 'end',
  ' ': 'toggle', '\r': 'enter', '\n': 'enter',
  a: 'all', n: 'none', i: 'invert', e: 'expand', c: 'collapse', '/': 'filter',
  q: 'quit', '\x1b': 'esc', '\x03': 'ctrlc',
};

// Split a chunk of raw input into keys (escape sequences stay whole).
function splitKeys(chunk) {
  const keys = [];
  const re = /\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Za-z]|[\s\S]/gu;
  let m;
  while ((m = re.exec(chunk))) keys.push(m[0]);
  return keys;
}

const pad = (s, n) => (s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length));

function box(node, st) {
  if (!node.dir) return st.sel[node.idx] ? c.green('[x]') : c.dim('[ ]');
  if (node.sel === 0) return c.dim('[ ]');
  return node.sel === node.files ? c.green('[x]') : c.yellow('[~]');
}

function fmtDay(d) {
  if (!d) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function render(st, { title, subtitle, editing }) {
  const cols = Math.max(50, (process.stdout.columns || 100) - 1);
  const rowsAvail = Math.max(5, (process.stdout.rows || 24) - 6);
  if (st.cursor < st.top) st.top = st.cursor;
  if (st.cursor >= st.top + rowsAvail) st.top = st.cursor - rowsAvail + 1;
  st.top = Math.max(0, Math.min(st.top, Math.max(0, st.rows.length - rowsAvail)));
  st.page = rowsAvail;

  const out = [];
  out.push(`${c.bold(c.cyan(title))}${subtitle ? `  ${c.dim(subtitle)}` : ''}`);
  const filterLine = editing
    ? `${c.cyan('/')} ${st.filter}${c.cyan('_')}  ${c.dim('enter: apply   esc: clear')}`
    : st.hit
      ? `${c.dim('filter:')} ${c.bold(st.filter)}  ${c.dim(`${fmtNum(st.hit.reduce((s, v) => s + v, 0))} matching   a/n/i act on these   esc: clear`)}`
      : c.dim('space select   right/left open/close   a all   n none   i invert   / filter   enter done   q cancel');
  out.push(filterLine);
  out.push(c.dim('-'.repeat(cols)));

  const RIGHT = 32;
  const view = st.rows.slice(st.top, st.top + rowsAvail);
  for (let i = 0; i < view.length; i++) {
    const n = view[i];
    const here = st.top + i === st.cursor;
    const indent = '  '.repeat(Math.max(0, n.depth));
    const arrow = n.dir ? (n.open || st.hit ? 'v ' : '> ') : '  ';
    const label = n.dir ? `${n.name}/` : n.name;
    const nameW = Math.max(8, cols - RIGHT - 8 - indent.length);
    const name = pad(shorten(label, nameW), nameW);
    const info = n.dir
      ? `${n.sel === n.files ? fmtNum(n.files) : `${fmtNum(n.sel)}/${fmtNum(n.files)}`} files ${fmtBytes(n.bytes).padStart(9)}`
      : `${fmtBytes(n.size).padStart(9)}  ${fmtDay(n.modified)}`;
    const on = n.dir ? n.sel > 0 : st.sel[n.idx];
    let text = `${indent}${c.dim(arrow)}${n.dir ? c.bold(name) : on ? name : c.dim(name)}`;
    text = `${here ? c.cyan('>') : ' '} ${box(n, st)} ${text} ${c.dim(info.padStart(RIGHT))}`;
    out.push(here ? `\x1b[7m${text.replace(/\x1b\[(?:2|22)m/g, '')}\x1b[27m` : text);
  }
  if (!st.rows.length) out.push(c.yellow('  Nothing matches the filter.'));
  while (out.length < rowsAvail + 3) out.push('');

  const r = st.root;
  const pos = st.rows.length > rowsAvail ? c.dim(`  ${st.cursor + 1}/${st.rows.length}`) : '';
  out.push(c.dim('-'.repeat(cols)));
  out.push(
    `${c.bold('Selected')} ${c.green(fmtNum(r.sel))} / ${fmtNum(r.files)} files, ` +
      `${c.green(fmtBytes(r.selBytes))} / ${fmtBytes(r.bytes)}${pos}`,
  );
  process.stdout.write('\x1b[H' + out.map((l) => `${l}\x1b[K`).join('\n') + '\x1b[J');
}

export function treeSelect(items, { title = 'Select files', subtitle, selected = true } = {}) {
  const st = new TreeState(items, { selected });
  const stdin = process.stdin;
  const stdout = process.stdout;
  let editing = false;
  let before = '';
  let done = false;
  closePrompts(); // readline must not read the raw keystrokes

  return new Promise((resolve) => {
    const draw = () => render(st, { title, subtitle, editing });
    const restore = () => {
      stdout.write('\x1b[?25h\x1b[?1049l'); // show cursor, leave the alternate screen
    };
    const finish = (value) => {
      done = true;
      stdin.off('data', onData);
      stdout.off('resize', draw);
      process.off('exit', restore);
      stdin.setRawMode(false);
      stdin.pause();
      restore();
      resolve(value);
    };

    const onKey = (raw) => {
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
        case 'up': return st.move(-1);
        case 'down': return st.move(1);
        case 'pgup': return st.move(-st.page);
        case 'pgdn': return st.move(st.page);
        case 'home': return st.move(-Infinity);
        case 'end': return st.move(Infinity);
        case 'right': return st.right();
        case 'left': return st.left();
        case 'toggle':
          if (st.current) st.toggle(st.current);
          return;
        case 'all': return st.selectAll(1);
        case 'none': return st.selectAll(0);
        case 'invert': return st.invert();
        case 'expand': return st.openAll(true);
        case 'collapse': return st.openAll(false);
        case 'filter':
          editing = true;
          before = st.filter;
          return;
        case 'esc':
          if (st.hit) st.setFilter('');
          return;
        case 'enter': return finish(st.selectedIndexes());
        case 'quit': return finish(null);
        case 'ctrlc': return finish(null);
      }
    };
    const onData = (chunk) => {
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
