import { c } from '#shared/ui/theme.ts';
import { formatCount, pluralize } from '#shared/utils/format.ts';
import type { TableInfo, TableStructure } from '../services/explore.ts';
import { renderRows, type Row, type ViewStyle } from './rows-view.ts';

// The list of tables and the structure of one, as text.

export const KIND_LABEL: Record<TableInfo['kind'], string> = {
  table: '',
  partitioned: 'partitioned',
  view: 'view',
  'materialized view': 'mat. view',
  'foreign table': 'foreign',
};

export function describeEstimate(t: TableInfo): string {
  if (t.kind === 'view') return '';
  return t.estimatedRows < 0 ? '? rows' : `~${pluralize(t.estimatedRows, 'row')}`;
}

export const TABLE_COLUMNS = ['schema', 'table', 'kind', 'rows (estimate)', 'size'];
export const TABLE_NUMERIC = new Set(['rows (estimate)', 'size']);

export const tableRows = (tables: TableInfo[]): Row[] =>
  tables.map((t) => ({
    schema: t.schema,
    table: t.name,
    kind: t.kind,
    'rows (estimate)': t.kind === 'view' ? '-' : t.estimatedRows < 0 ? '?' : formatCount(t.estimatedRows),
    size: t.size,
  }));

export const STRUCTURE_COLUMNS = ['column', 'type', 'null', 'key', 'default'];

export const structureRows = ({ columns }: TableStructure): Row[] =>
  columns.map((col) => ({
    column: col.name,
    type: col.type,
    null: col.nullable ? 'null' : 'not null',
    key: col.primaryKey === null ? '-' : 'PK',
    default: col.default ?? '-',
  }));

/** Columns as a table, then indexes and constraints with their full definition. */
export function renderStructure(structure: TableStructure, width: number, style: ViewStyle = {}): string {
  const lines = [renderRows(STRUCTURE_COLUMNS, structureRows(structure), 1, width, style)];
  const section = (title: string, items: Array<{ name: string; definition: string }>): void => {
    if (!items.length) return;
    lines.push('', c.bold(title));
    for (const item of items) lines.push(`  ${item.name}`, `    ${c.dim(item.definition)}`);
  };
  section('Indexes', structure.indexes);
  section('Constraints', structure.constraints);
  return lines.join('\n');
}
