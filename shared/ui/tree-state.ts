export interface TreeItem {
  /** "folder/sub/file.ext" */
  path: string;
  size: number;
  modified?: Date | null;
}

export interface FileNode {
  dir: false;
  name: string;
  parent: DirNode;
  depth: number;
  /** Position in the list given to the picker. */
  index: number;
  size: number;
  modified: Date | null;
}

export interface DirNode {
  dir: true;
  name: string;
  parent: DirNode | null;
  depth: number;
  children: TreeNode[];
  open: boolean;
  files: number;
  bytes: number;
  selectedFiles: number;
  selectedBytes: number;
  /** Files below this folder that match the filter. */
  hits: number;
}

export type TreeNode = FileNode | DirNode;

function newDir(name: string, parent: DirNode | null): DirNode {
  return {
    dir: true,
    name,
    parent,
    depth: parent ? parent.depth + 1 : -1,
    children: [],
    open: false,
    files: 0,
    bytes: 0,
    selectedFiles: 0,
    selectedBytes: 0,
    hits: 0,
  };
}

export function buildTree(items: TreeItem[]): DirNode {
  const root = newDir('', null);
  root.open = true;
  const folders = new Map<string, DirNode>([['', root]]);
  const folder = (parts: string[]): DirNode => {
    const id = parts.join('/');
    const known = folders.get(id);
    if (known) return known;
    const parent = folder(parts.slice(0, -1));
    const dir = newDir(parts.at(-1)!, parent);
    parent.children.push(dir);
    folders.set(id, dir);
    return dir;
  };

  items.forEach((item, index) => {
    const parts = item.path.split('/').filter(Boolean);
    const parent = folder(parts.slice(0, -1));
    parent.children.push({
      dir: false,
      name: parts.at(-1) ?? item.path,
      parent,
      depth: parent.depth + 1,
      index,
      size: item.size,
      modified: item.modified ?? null,
    });
    for (let dir: DirNode | null = parent; dir; dir = dir.parent) {
      dir.files++;
      dir.bytes += item.size;
    }
  });

  for (const dir of folders.values()) {
    dir.children.sort((a, b) =>
      a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true }),
    );
  }
  // With a single top folder, open it so the files are visible right away.
  for (let dir = root; dir.children.length === 1 && dir.children[0]!.dir; dir = dir.children[0] as DirNode)
    (dir.children[0] as DirNode).open = true;
  return root;
}

function* filesUnder(node: DirNode): Generator<FileNode> {
  for (const ch of node.children) {
    if (ch.dir) yield* filesUnder(ch);
    else yield ch;
  }
}

function* dirsUnder(node: DirNode): Generator<DirNode> {
  for (const ch of node.children) {
    if (ch.dir) {
      yield ch;
      yield* dirsUnder(ch);
    }
  }
}

function pathOf(node: TreeNode): string {
  const parts: string[] = [];
  for (let n: TreeNode | null = node; n?.parent; n = n.parent) parts.unshift(n.name);
  return parts.join('/');
}

/** What is open, selected and filtered. Knows nothing about the terminal, so it can be tested. */
export class TreeState {
  readonly root: DirNode;
  /** Rows on screen when everything fits: open folders and their content. */
  rows: TreeNode[] = [];
  cursor = 0;
  /** First row shown, and how many fit. Set while drawing. */
  top = 0;
  page = 10;
  filter = '';
  private readonly fileNodes: FileNode[];
  private readonly selected: Uint8Array;
  /** 1 for each file that matches the filter; null without a filter. */
  private matches: Uint8Array | null = null;

  constructor(items: TreeItem[], opts: { selected?: boolean } = {}) {
    this.root = buildTree(items);
    this.fileNodes = [...filesUnder(this.root)];
    this.selected = new Uint8Array(items.length);
    if (opts.selected ?? true) this.fileNodes.forEach((f) => this.select(f, true));
    this.refresh();
  }

  isSelected(file: FileNode): boolean {
    return this.selected[file.index] === 1;
  }

  get isFiltered(): boolean {
    return this.matches !== null;
  }

  get matchCount(): number {
    return this.matches?.reduce((sum, v) => sum + v, 0) ?? 0;
  }

  private select(file: FileNode, on: boolean): void {
    if (this.isSelected(file) === on) return;
    this.selected[file.index] = on ? 1 : 0;
    const sign = on ? 1 : -1;
    for (let dir: DirNode | null = file.parent; dir; dir = dir.parent) {
      dir.selectedFiles += sign;
      dir.selectedBytes += sign * file.size;
    }
  }

  /** Files an action applies to: everything under the node, or only the ones that match the filter. */
  private targets(node: TreeNode = this.root): FileNode[] {
    const all = node.dir ? [...filesUnder(node)] : [node];
    return this.matches ? all.filter((f) => this.matches![f.index]) : all;
  }

  toggle(node: TreeNode): void {
    const files = this.targets(node);
    const allOn = files.every((f) => this.isSelected(f));
    files.forEach((f) => this.select(f, !allOn));
  }

  selectAll(on: boolean): void {
    this.targets().forEach((f) => this.select(f, on));
  }

  invert(): void {
    this.targets().forEach((f) => this.select(f, !this.isSelected(f)));
  }

  openAll(open: boolean): void {
    for (const d of dirsUnder(this.root)) d.open = open;
    this.refresh();
  }

  setFilter(text: string): void {
    this.filter = text;
    const needle = text.trim().toLowerCase();
    for (const d of dirsUnder(this.root)) d.hits = 0;
    if (!needle) {
      this.matches = null;
    } else {
      this.matches = new Uint8Array(this.selected.length);
      for (const f of this.fileNodes) {
        if (!pathOf(f).toLowerCase().includes(needle)) continue;
        this.matches[f.index] = 1;
        for (let dir: DirNode | null = f.parent; dir; dir = dir.parent) dir.hits++;
      }
    }
    this.cursor = 0;
    this.top = 0;
    this.refresh();
  }

  /** Visible rows: open folders, or with a filter every folder that contains a match. */
  private refresh(): void {
    const rows: TreeNode[] = [];
    const walk = (node: DirNode): void => {
      for (const ch of node.children) {
        if (this.matches && (ch.dir ? !ch.hits : !this.matches[ch.index])) continue;
        rows.push(ch);
        if (ch.dir && (ch.open || this.matches)) walk(ch);
      }
    };
    walk(this.root);
    this.rows = rows;
    this.cursor = Math.max(0, Math.min(this.cursor, rows.length - 1));
  }

  get current(): TreeNode | undefined {
    return this.rows[this.cursor];
  }

  move(delta: number): void {
    this.cursor = Math.max(0, Math.min(this.rows.length - 1, this.cursor + delta));
  }

  /** Open the folder, or step into it when it is already open. */
  right(): void {
    const n = this.current;
    if (!n?.dir) return;
    if (!n.open && !this.matches) {
      n.open = true;
      this.refresh();
    } else if (n.children.length) {
      this.move(1);
    }
  }

  /** Close the folder, or jump to the parent. */
  left(): void {
    const n = this.current;
    if (!n) return;
    if (n.dir && n.open && !this.matches) {
      n.open = false;
      this.refresh();
      return;
    }
    const i = n.parent ? this.rows.indexOf(n.parent) : -1;
    if (i >= 0) this.cursor = i;
  }

  selectedIndexes(): number[] {
    return [...this.selected.keys()].filter((i) => this.selected[i] === 1);
  }
}
