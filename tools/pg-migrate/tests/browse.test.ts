import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { cellText, fitColumns, renderRecord, renderRows } from '../lib/prompts/rows-view.ts';
import { rowsSql } from '../lib/services/explore.ts';
import { displayWidth } from '#shared/utils/format.ts';

const widest = (text: string): number =>
  Math.max(
    ...stripVTControlCharacters(text)
      .split('\n')
      .map((line) => displayWidth(line)),
  );

describe('database navigator', () => {
  const columns = ['id', 'email', 'bio', 'created_at', 'notes', 'extra_a', 'extra_b', 'extra_c'];
  const rows = [1, 2, 3].map((n) => ({
    id: String(n),
    email: `user${n}@example.com`,
    bio: 'x'.repeat(200),
    created_at: '2026-12-17 10:00:00+00',
    notes: null,
    extra_a: 'line one\nline two',
    extra_b: '',
    extra_c: 'z',
  }));

  it('never draws a page wider than the terminal', () => {
    for (const width of [40, 80, 120, 200])
      expect(widest(renderRows(columns, rows, 1, width))).toBeLessThanOrEqual(width);
  });

  it('leaves out the columns that do not fit, and says so', () => {
    const layout = fitColumns(columns, rows, 60, 1);
    expect(layout.columns[0]).toBe('id');
    expect(layout.hidden).toBeGreaterThan(0);
    expect(layout.columns.length + layout.hidden).toBe(columns.length);
    expect(renderRows(columns, rows, 1, 60)).toContain(`+${layout.hidden} more columns`);
    expect(fitColumns(columns, rows, 400, 1).hidden).toBe(0);
  });

  it('shows NULL, empty text and line breaks on one line', () => {
    expect(stripVTControlCharacters(cellText(null))).toBe('NULL');
    expect(stripVTControlCharacters(cellText(''))).toBe("''");
    expect(cellText('a\nb\tc')).toBe('a↵b→c');
  });

  it('shows every column of one row, values in full', () => {
    const text = stripVTControlCharacters(renderRecord(rows[0]!, columns, 80));
    for (const name of columns) expect(text).toContain(name);
    expect(text.replace(/[\s│]/g, '')).toContain('x'.repeat(200));
    expect(widest(text)).toBeLessThanOrEqual(80);
  });

  it('builds a quoted, paged SELECT that returns text', () => {
    expect(
      rowsSql('my schema', 'Order"s', {
        columns: ['id', 'Total'],
        filter: ' total > 5 ',
        orderBy: [{ column: 'id', descending: true }],
        limit: 20,
        offset: 40,
      }),
    ).toBe(
      'select "id"::text as "id", "Total"::text as "Total" from "my schema"."Order""s" where total > 5 order by "id" desc limit 20 offset 40',
    );
    expect(rowsSql('public', 't', { columns: ['a'], orderBy: [], limit: 5, offset: 0 })).toBe(
      'select "a"::text as "a" from "public"."t" limit 5 offset 0',
    );
  });
});
