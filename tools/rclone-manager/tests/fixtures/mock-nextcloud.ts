import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RawShare } from '../../lib/services/nextcloud/shares.ts';

export const LOGIN = 'sara@example.com';
export const APP_PASSWORD = 'app-pass-123';

export interface MockNextcloud {
  base: string;
  /** "METHOD /path" of every request, in order. */
  requests: string[];
  shares: RawShare[];
  revoked: boolean;
  /** How many polls answer "not yet" before the sign-in is approved. */
  pendingPolls: number;
  close(): Promise<void>;
}

const PEOPLE = [
  { label: 'Omar Adel', shareWithDisplayNameUnique: 'omar@example.com', value: { shareWith: 'omar.adel' } },
  { label: 'Omar Adel', shareWithDisplayNameUnique: 'omar2@example.com', value: { shareWith: 'omar.adel2' } },
  { label: 'Mona Said', shareWithDisplayNameUnique: 'mona@example.com', value: { shareWith: 'mona.said' } },
];

/** An in-memory Nextcloud: status, branding, Login Flow v2, account and shares. `fallback` handles the rest. */
export async function startMockNextcloud(fallback?: http.RequestListener): Promise<MockNextcloud> {
  const mock: MockNextcloud = {
    base: '',
    requests: [],
    shares: [],
    revoked: false,
    pendingPolls: 1,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  let nextId = 1;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const route = `${req.method} ${url.pathname}`;
    mock.requests.push(route);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const ocs = (data: unknown, status = 200, message = 'OK') =>
      json(status, { ocs: { meta: { statuscode: status, message }, data } });

    if (!/^\/(status\.php|ocs\/|index\.php\/login|login)/.test(url.pathname) && fallback) return fallback(req, res);

    let raw = '';
    req.on('data', (d: Buffer) => (raw += d.toString()));
    req.on('end', () => {
      const form = new URLSearchParams(raw);
      if (route === 'GET /status.php')
        return json(200, { installed: true, maintenance: false, versionstring: '31.0.8' });
      if (route === 'GET /ocs/v2.php/cloud/capabilities')
        return ocs({ capabilities: { theming: { name: 'Acme Cloud' } } });
      if (route === 'POST /index.php/login/v2')
        // A wrong public host on purpose, as behind a misconfigured reverse proxy.
        return json(200, {
          login: 'https://wrong-host.invalid/login/v2/flow/abc',
          poll: { token: 'tok', endpoint: 'https://wrong-host.invalid/login/v2/poll' },
        });
      if (route === 'POST /login/v2/poll') {
        if (form.get('token') !== 'tok' || mock.pendingPolls-- > 0) return json(404, []);
        return json(200, { server: 'https://wrong-host.invalid', loginName: LOGIN, appPassword: APP_PASSWORD });
      }

      const expected = `Basic ${Buffer.from(`${LOGIN}:${APP_PASSWORD}`).toString('base64')}`;
      if (mock.revoked || req.headers.authorization !== expected || req.headers['ocs-apirequest'] !== 'true')
        return ocs([], 401, 'Current user is not logged in');

      if (route === 'GET /ocs/v2.php/cloud/user')
        return ocs({
          id: 'sara.ali',
          'display-name': 'Sara Ali',
          email: LOGIN,
          quota: { used: 1024 ** 3, quota: 10 * 1024 ** 3 },
        });
      if (route === 'DELETE /ocs/v2.php/core/apppassword') {
        mock.revoked = true;
        return ocs([]);
      }
      if (route === 'GET /ocs/v2.php/apps/files_sharing/api/v1/sharees') {
        const q = (url.searchParams.get('search') ?? '').toLowerCase();
        return ocs({
          exact: { users: [], groups: [] },
          users: PEOPLE.filter((p) => JSON.stringify(p).toLowerCase().includes(q)),
          groups: 'developers'.includes(q) ? [{ label: 'Developers', value: { shareWith: 'developers' } }] : [],
        });
      }

      const m = /^\/ocs\/v2\.php\/apps\/files_sharing\/api\/v1\/shares(?:\/(\d+))?$/.exec(url.pathname);
      if (!m) return ocs([], 404, 'Invalid query');
      if (m[1]) {
        const share = mock.shares.find((s) => s.id === m[1]);
        if (!share) return ocs([], 404, 'Wrong share ID, share does not exist');
        if (req.method === 'DELETE') mock.shares = mock.shares.filter((s) => s !== share);
        if (req.method === 'PUT') {
          if (form.has('permissions')) share.permissions = Number(form.get('permissions'));
          if (form.has('expireDate')) share.expiration = form.get('expireDate') || null;
          if (form.has('note')) share.note = form.get('note') ?? '';
          return ocs(share);
        }
        return ocs([share]);
      }
      if (req.method === 'POST') {
        const path = form.get('path') ?? '';
        const share: RawShare = {
          id: String(nextId++),
          share_type: Number(form.get('shareType')),
          path,
          item_type: /\.\w+$/.test(path) ? 'file' : 'folder',
          share_with: form.get('shareWith'),
          share_with_displayname: form.get('shareWith'),
          uid_owner: 'sara.ali',
          permissions: Number(form.get('permissions')),
          expiration: form.get('expireDate') ? `${form.get('expireDate')} 00:00:00` : null,
          note: form.get('note') ?? '',
          file_source: 77,
        };
        mock.shares.push(share);
        return ocs(share);
      }
      const path = url.searchParams.get('path');
      return ocs(mock.shares.filter((s) => !path || s.path === path));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  mock.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return mock;
}
