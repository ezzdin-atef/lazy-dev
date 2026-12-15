import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { localPath } from '../lib/local-files.ts';
import { selectFiles } from '../lib/selection.ts';

const files = ['db/a.sql.gz', 'db/b.sql.gz', 'img/c.png', 'readme.md'].map((key, i) => ({
  key,
  size: 1,
  modified: new Date(2026, 0, [3, 9, 1, 5][i]),
}));
const pick = (text: string): string[] => selectFiles(text, files).map((f) => f.key);

describe('selectFiles', () => {
  it.each([
    ['all', files.map((f) => f.key)],
    ['', files.map((f) => f.key)],
    ['3', ['img/c.png']],
    ['4,1-2', ['db/a.sql.gz', 'db/b.sql.gz', 'readme.md']],
    ['latest', ['db/b.sql.gz']],
    ['latest:2', ['db/b.sql.gz', 'readme.md']],
    ['*.gz', ['db/a.sql.gz', 'db/b.sql.gz']],
    ['IMG', ['img/c.png']],
  ])('"%s"', (text, expected) => expect(pick(text)).toEqual(expected));

  it('refuses numbers outside the list and patterns without a match', () => {
    expect(() => pick('9')).toThrow('9 is not in the list (1-4)');
    expect(() => pick('*.zip')).toThrow('Nothing matches');
  });
});

describe('localPath', () => {
  it('never leaves the folder', () => {
    expect(localPath('out', '../secret')).toBeNull();
    expect(localPath('out', 'a/../../b')).toBeNull();
    expect(localPath('out', '/a//b.txt')).toBe(path.join('out', 'a', 'b.txt'));
  });

  it('makes names valid on Windows only', () => {
    expect(localPath('out', 'a:b/con.txt/x.', 'win32')).toBe(path.join('out', 'a_b', '_con.txt', 'x_'));
    expect(localPath('out', 'a:b', 'linux')).toBe(path.join('out', 'a:b'));
  });
});
