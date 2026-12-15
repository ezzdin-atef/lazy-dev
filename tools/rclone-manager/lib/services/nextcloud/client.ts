import { AppError } from '#shared/errors.ts';
import { logger } from '../../utils/logger.ts';
import type { NextcloudCredentials } from './location.ts';
import { request, statusError, type OcsBody } from './request.ts';
import { toShare, type RawShare, type Share, type Sharee, type ShareeKind } from './shares.ts';

// rclone moves the files. This covers what rclone cannot do on Nextcloud: the account and sharing (OCS API).

export interface NextcloudAccount {
  id: string;
  displayName: string;
  email: string | undefined;
  usedBytes: number | undefined;
  /** Undefined when the account has no limit. */
  quotaBytes: number | undefined;
}

interface RawSharee {
  label: string;
  shareWithDisplayNameUnique?: string;
  value: { shareWith: string };
}
type RawSharees = Partial<Record<'users' | 'groups', RawSharee[]>>;

const SHARES = '/apps/files_sharing/api/v1/shares';

export class NextcloudClient {
  private readonly conn: NextcloudCredentials;

  constructor(conn: NextcloudCredentials) {
    this.conn = conn;
  }

  private async ocs<T>(method: string, path: string, params: Record<string, string> = {}): Promise<T> {
    const form = method === 'POST' || method === 'PUT';
    const query = new URLSearchParams({ format: 'json', ...(form ? {} : params) });
    const auth = Buffer.from(`${this.conn.login}:${this.conn.password}`).toString('base64');
    const res = await request(this.conn.base, `/ocs/v2.php${path}?${query.toString()}`, {
      method,
      headers: { 'OCS-APIRequest': 'true', Authorization: `Basic ${auth}` },
      ...(form ? { body: new URLSearchParams(params) } : {}),
    });
    logger.debug(`nextcloud ${method} ${path} -> ${res.status}`);
    const body = (await res.json().catch(() => null)) as OcsBody<T> | null;
    if (!res.ok) throw statusError(res.status, body?.ocs?.meta?.message);
    if (!body?.ocs)
      throw new AppError('UNKNOWN', 'Nextcloud sent an unexpected answer', { detail: `${method} ${path}` });
    return body.ocs.data as T;
  }

  async account(): Promise<NextcloudAccount> {
    const u = await this.ocs<{
      id: string;
      'display-name'?: string;
      displayname?: string;
      email?: string | null;
      quota?: { used?: number; quota?: number | string };
    }>('GET', '/cloud/user');
    // quota is negative or "none" for accounts without a limit.
    const quota = Number(u.quota?.quota);
    return {
      id: u.id,
      displayName: u['display-name'] || u.displayname || u.id,
      email: u.email || undefined,
      usedBytes: u.quota?.used,
      quotaBytes: quota > 0 ? quota : undefined,
    };
  }

  /** Delete the app password this client is using. */
  async revokeAppPassword(): Promise<void> {
    await this.ocs('DELETE', '/core/apppassword');
  }

  async searchSharees(query: string, kinds: ShareeKind[] = ['user', 'group']): Promise<Sharee[]> {
    const data = await this.ocs<RawSharees & { exact?: RawSharees }>('GET', '/apps/files_sharing/api/v1/sharees', {
      search: query,
      itemType: 'file',
      perPage: '25',
      lookup: 'false',
      ...Object.fromEntries(kinds.map((k, i) => [`shareType[${i}]`, k === 'user' ? '0' : '1'])),
    });
    const found = new Map<string, Sharee>();
    for (const kind of kinds) {
      const key = kind === 'user' ? 'users' : 'groups';
      for (const s of [...(data.exact?.[key] ?? []), ...(data[key] ?? [])]) {
        const id = s.value.shareWith;
        found.set(`${kind}:${id}`, { kind, id, label: s.label, extra: s.shareWithDisplayNameUnique || undefined });
      }
    }
    return [...found.values()];
  }

  async listShares(opts: { path?: string; incoming?: boolean } = {}): Promise<Share[]> {
    const raw = await this.ocs<RawShare[]>('GET', SHARES, {
      ...(opts.path ? { path: opts.path, reshares: 'true' } : {}),
      ...(opts.incoming ? { shared_with_me: 'true' } : {}),
    });
    return raw.map((r) => toShare(r, this.conn.base, opts.incoming));
  }

  async getShare(id: string): Promise<Share> {
    const raw = await this.ocs<RawShare[]>('GET', `${SHARES}/${encodeURIComponent(id)}`);
    if (!raw[0]) throw statusError(404, `No share with id ${id}`);
    return toShare(raw[0], this.conn.base);
  }

  async createShare(input: {
    path: string;
    sharee: Pick<Sharee, 'kind' | 'id'>;
    permissions: number;
    expires?: string | undefined;
    note?: string | undefined;
  }): Promise<Share> {
    const raw = await this.ocs<RawShare>('POST', SHARES, {
      path: input.path,
      shareType: input.sharee.kind === 'user' ? '0' : '1',
      shareWith: input.sharee.id,
      permissions: String(input.permissions),
      ...(input.expires ? { expireDate: input.expires } : {}),
      ...(input.note ? { note: input.note } : {}),
    });
    return toShare(raw, this.conn.base);
  }

  /** Only the given fields change. An empty `expires` removes the expiry date. */
  async updateShare(
    id: string,
    patch: { permissions?: number | undefined; expires?: string | undefined; note?: string | undefined },
  ): Promise<Share> {
    const raw = await this.ocs<RawShare>('PUT', `${SHARES}/${encodeURIComponent(id)}`, {
      ...(patch.permissions !== undefined ? { permissions: String(patch.permissions) } : {}),
      ...(patch.expires !== undefined ? { expireDate: patch.expires } : {}),
      ...(patch.note !== undefined ? { note: patch.note } : {}),
    });
    return toShare(raw, this.conn.base);
  }

  async deleteShare(id: string): Promise<void> {
    await this.ocs('DELETE', `${SHARES}/${encodeURIComponent(id)}`);
  }
}
