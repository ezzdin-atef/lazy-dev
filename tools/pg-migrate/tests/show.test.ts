import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { cellText, renderCsv, renderMarkdown, renderRecord, renderRows, renderWide } from '../lib/prompts/rows-view.ts';
import { jsonRowsSql, type TableInfo } from '../lib/services/explore.ts';
import { findTable, pickColumns } from '../lib/workflows/show.ts';

const table = (schema: string, name: string): TableInfo => ({
  schema,
  name,
  kind: 'table',
  estimatedRows: 1,
  size: '8 kB',
});

describe('show', () => {
  const rows = [
    { id: '7', note: 'a|b, "c"\nd' },
    { id: '1234', note: null },
    { id: '5', note: '' },
  ];

  it('uses only ASCII around the data in a pipe, with numbers on the right', () => {
    const text = stripVTControlCharacters(
      renderRows(['id', 'note'], [...rows, { id: '1', note: 'x'.repeat(99) }], 1, 40, {
        ascii: true,
        numeric: new Set(['id']),
      }),
    );
    expect(text).toMatch(/^[\x20-\x7e\n]+$/);
    expect(text).toMatch(/\|\s+7 \| a\|b, "c"\\nd/);
    expect(text).toContain('x~');
  });

  it('names the columns that do not fit', () => {
    const wide = { a: 'x'.repeat(30), b: 'y'.repeat(30), last_one: 'z'.repeat(30) };
    expect(renderRows(Object.keys(wide), [wide], 1, 40)).toContain('last_one');
  });

  it('keeps every column in a wide table, inside the terminal', () => {
    const row = Object.fromEntries(['id', 'b', 'c', 'd', 'e'].map((name) => [name, `${name}-${'x'.repeat(28)}`]));
    const text = stripVTControlCharacters(renderWide(Object.keys(row), [row], 1, 80));
    for (const value of Object.values(row)) expect(text).toContain(value);
    for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(80);
  });

  it('shows IDs in full, and one line per row for emoji and right-to-left text', () => {
    const row = {
      id: '3f2b8c1e-9a4d-4c1b-8e2f-112233445566',
      name: '\u200fسارة ❤️ 🇪🇬',
      at: '2026-12-17 10:00:00.123+00',
    };
    const text = stripVTControlCharacters(renderRows(Object.keys(row), [row], 1, 100));
    expect(text).toContain(row.id);
    expect(text).toContain('2026-12-17 10:00:00+00');
    expect(text).not.toContain('\u200f');
    expect(text.split('\n')).toHaveLength(5);
  });

  it('does not let data control the terminal', () => {
    expect(cellText('\x1b[31mred\x07')).toBe('?[31mred?');
    expect(renderRecord({ a: '\x1b[2J' }, ['a'], 60)).not.toContain('\x1b[2J');
  });

  it('indents JSON in a record, unless that would change a number', () => {
    expect(renderRecord({ a: '{"b": 1}' }, ['a'], 60)).toContain('  "b": 1');
    expect(renderRecord({ a: '{"b": 12345678901234567890}' }, ['a'], 60)).toContain('12345678901234567890');
  });

  it('writes CSV and Markdown', () => {
    expect(renderCsv(['id', 'note'], rows)).toBe('id,note\n7,"a|b, ""c""\nd"\n1234,\n5,""');
    expect(renderMarkdown(['id', 'note'], rows, new Set(['id']))).toBe(
      '| id | note |\n| ---: | --- |\n| 7 | a\\|b, "c"<br>d |\n| 1234 | NULL |\n| 5 |  |',
    );
  });

  it('lets PostgreSQL write the JSON', () => {
    expect(jsonRowsSql('public', 't', { columns: ['a'], orderBy: [], limit: 5, offset: 0 })).toBe(
      'select row_to_json("_page_row")::text as json from (select "a" from "public"."t" limit 5 offset 0) "_page_row"',
    );
  });

  it('finds tables by name, and asks for the schema when several match', () => {
    const tables = [table('public', 'users'), table('sales', 'users'), table('sales', 'Orders')];
    expect(findTable(tables, 'orders', 'shop').name).toBe('Orders');
    expect(findTable(tables, 'sales.users', 'shop').schema).toBe('sales');
    expect(() => findTable(tables, 'users', 'shop')).toThrow('Several tables');
    expect(() => findTable(tables, 'nope', 'shop')).toThrow('No table "nope"');
  });

  it('accepts columns the way Bash and PowerShell pass them', () => {
    const all = ['id', 'email', 'full name'];
    for (const given of [['id,email'], ['id', 'email'], ['id email']])
      expect(pickColumns(all, given)).toEqual(['id', 'email']);
    expect(pickColumns(all, ['full name'])).toEqual(['full name']);
    expect(() => pickColumns(all, ['nope'])).toThrow('No column "nope"');
  });
});
