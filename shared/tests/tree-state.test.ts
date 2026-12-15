import { describe, expect, it } from 'vitest';
import { TreeState } from '#shared/ui/tree-state.ts';

const items = ['db/2026/b.sql', 'db/2026/a.sql', 'db/notes.txt', 'readme.md'].map((path, i) => ({ path, size: i + 1 }));
const names = (tree: TreeState): string[] => tree.rows.map((row) => row.name);

describe('TreeState', () => {
  it('shows folders first and opens them on demand', () => {
    const tree = new TreeState(items);
    expect(names(tree)).toEqual(['db', 'readme.md']);
    tree.right();
    expect(names(tree)).toEqual(['db', '2026', 'notes.txt', 'readme.md']);
    tree.openAll(true);
    expect(names(tree)).toEqual(['db', '2026', 'a.sql', 'b.sql', 'notes.txt', 'readme.md']);
  });

  it('selects whole folders and counts sizes', () => {
    const tree = new TreeState(items, { selected: false });
    tree.toggle(tree.current!);
    expect(tree.selectedIndexes()).toEqual([0, 1, 2]);
    expect(tree.root).toMatchObject({ selectedFiles: 3, selectedBytes: 6, files: 4, bytes: 10 });
    tree.invert();
    expect(tree.selectedIndexes()).toEqual([3]);
  });

  it('acts only on the matching files while filtered', () => {
    const tree = new TreeState(items);
    tree.setFilter('.SQL');
    expect(tree.matchCount).toBe(2);
    expect(names(tree)).toEqual(['db', '2026', 'a.sql', 'b.sql']);
    tree.selectAll(false);
    tree.setFilter('');
    expect(tree.selectedIndexes()).toEqual([2, 3]);
  });
});
