import { AppError } from '#shared/errors.ts';

// Share permissions, expiry dates and people: the rules, without any network access.

export type ShareRole = 'view' | 'edit';

const READ = 1;
const UPDATE = 2;
const CREATE = 4;
const DELETE = 8;
const RESHARE = 16;

export function permissionBits(role: ShareRole, isDir: boolean, reshare = false): number {
  let bits = READ;
  if (role === 'edit') bits |= isDir ? UPDATE | CREATE | DELETE : UPDATE;
  return reshare ? bits | RESHARE : bits;
}

export function canReshare(bits: number): boolean {
  return (bits & RESHARE) !== 0;
}

export function describePermissions(bits: number): string {
  const all = ['view'];
  if (bits & UPDATE) all.push('edit');
  if (bits & CREATE) all.push('create');
  if (bits & DELETE) all.push('delete');
  if (all.length === 1) all[0] = 'view only';
  if (canReshare(bits)) all.push('reshare');
  return all.join(', ');
}

function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** "2026-12-31" or "30d" -> YYYY-MM-DD, "none" -> "" (no expiry). */
export function parseExpiry(input: string, now = new Date()): string {
  const v = input.trim().toLowerCase();
  if (v === 'none') return '';
  const days = /^(\d{1,4})d$/.exec(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  const day = days
    ? isoDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + Number(days[1])))
    : m && isoDay(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) === v
      ? v
      : undefined;
  const hint = 'Use a date like 2027-01-31, a number of days like 30d, or none.';
  if (!day) throw new AppError('INVALID_INPUT', `"${input}" is not a valid expiry`, { hint });
  if (day <= isoDay(now)) throw new AppError('INVALID_INPUT', 'The expiry must be in the future', { hint });
  return day;
}

export type ShareeKind = 'user' | 'group';

export interface Sharee {
  kind: ShareeKind;
  id: string;
  label: string;
  /** Email or other text that tells apart people with the same name. */
  extra: string | undefined;
}

export interface Share {
  id: string;
  kind: ShareeKind | 'other';
  path: string;
  isDir: boolean;
  withId: string;
  withLabel: string;
  owner: string;
  permissions: number;
  /** YYYY-MM-DD */
  expires: string | undefined;
  note: string | undefined;
  /** Address that opens the item for people who have access to it. */
  link: string;
}

export interface RawShare {
  id: string | number;
  share_type: number;
  path?: string;
  file_target?: string;
  item_type?: string;
  share_with?: string | null;
  share_with_displayname?: string | null;
  uid_owner?: string;
  displayname_owner?: string;
  permissions: number;
  expiration?: string | null;
  note?: string;
  file_source?: number;
}

export function toShare(raw: RawShare, base: string, incoming = false): Share {
  return {
    id: String(raw.id),
    kind: raw.share_type === 0 ? 'user' : raw.share_type === 1 ? 'group' : 'other',
    path: (incoming ? raw.file_target : raw.path) ?? raw.path ?? '',
    isDir: raw.item_type === 'folder',
    withId: raw.share_with ?? '',
    withLabel: raw.share_with_displayname || raw.share_with || '(link)',
    owner: raw.displayname_owner || raw.uid_owner || '',
    permissions: Number(raw.permissions),
    expires: raw.expiration ? raw.expiration.slice(0, 10) : undefined,
    note: raw.note || undefined,
    link: raw.file_source === undefined ? base : `${base}/index.php/f/${raw.file_source}`,
  };
}

/** Only an exact id, email or (unique) full name counts: a typo must never share with the wrong person. */
export function matchSharee(candidates: Sharee[], query: string): Sharee {
  const q = query.trim().toLowerCase();
  const byId = candidates.find((s) => s.id.toLowerCase() === q);
  if (byId) return byId;
  const named = candidates.filter((s) => s.label.toLowerCase() === q || s.extra?.toLowerCase() === q);
  if (named.length === 1) return named[0]!;
  const near = candidates.slice(0, 5).map((s) => `${s.id} (${s.label})`);
  throw new AppError(
    'INVALID_INPUT',
    named.length > 1 ? `Several matches for "${query}"` : `No exact match for "${query}"`,
    { hint: near.length ? `Did you mean: ${near.join(', ')}? Use the first value.` : 'Check the username.' },
  );
}
