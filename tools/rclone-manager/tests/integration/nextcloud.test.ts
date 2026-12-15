import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextcloudClient } from '../../lib/services/nextcloud/client.ts';
import { matchSharee, permissionBits } from '../../lib/services/nextcloud/shares.ts';
import { probeNextcloud, startLogin, waitForLogin } from '../../lib/services/nextcloud/sign-in.ts';
import { APP_PASSWORD, LOGIN, startMockNextcloud, type MockNextcloud } from '../fixtures/mock-nextcloud.ts';

let mock: MockNextcloud;
let client: NextcloudClient;

beforeEach(async () => {
  mock = await startMockNextcloud();
  client = new NextcloudClient({ base: mock.base, login: LOGIN, password: APP_PASSWORD });
});
afterEach(() => mock.close());

describe('connecting', () => {
  it('recognises a Nextcloud server and its brand name', async () => {
    expect(await probeNextcloud(mock.base)).toEqual({
      base: mock.base,
      version: '31.0.8',
      maintenance: false,
      brand: 'Acme Cloud',
    });
  });

  it('explains when nothing is listening', async () => {
    await mock.close();
    await expect(probeNextcloud(mock.base)).rejects.toMatchObject({ code: 'CONNECTION_REFUSED' });
  });

  it('signs in through the browser flow, staying on the server the user entered', async () => {
    mock.pendingPolls = 2;
    const flow = await startLogin(mock.base);
    expect(flow.loginUrl).toBe(`${mock.base}/login/v2/flow/abc`);
    expect(flow.pollUrl).toBe(`${mock.base}/login/v2/poll`);
    expect(await waitForLogin(flow, { intervalMs: 5 })).toEqual({ login: LOGIN, password: APP_PASSWORD });
    expect(mock.requests.filter((r) => r === 'POST /login/v2/poll')).toHaveLength(3);
  });

  it('stops waiting when cancelled or out of time', async () => {
    mock.pendingPolls = 1000;
    const flow = await startLogin(mock.base);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(waitForLogin(flow, { intervalMs: 5, signal: controller.signal })).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    await expect(waitForLogin(flow, { intervalMs: 5, timeoutMs: 50 })).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('account', () => {
  it('reads the account and can revoke its own app password', async () => {
    expect(await client.account()).toEqual({
      id: 'sara.ali',
      displayName: 'Sara Ali',
      email: LOGIN,
      usedBytes: 1024 ** 3,
      quotaBytes: 10 * 1024 ** 3,
    });
    await client.revokeAppPassword();
    await expect(client.account()).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });
});

describe('sharing', () => {
  it('creates, lists, changes and removes a share', async () => {
    const sharee = matchSharee(await client.searchSharees('mona', ['user']), 'mona.said');
    const share = await client.createShare({
      path: '/Reports & more/q4 #1.pdf',
      sharee,
      permissions: permissionBits('view', false),
      expires: '2030-01-31',
    });
    expect(share).toMatchObject({
      path: '/Reports & more/q4 #1.pdf',
      withId: 'mona.said',
      kind: 'user',
      permissions: 1,
      expires: '2030-01-31',
      link: `${mock.base}/index.php/f/77`,
    });
    expect(await client.listShares({ path: '/Reports & more/q4 #1.pdf' })).toHaveLength(1);
    expect(await client.listShares({ path: '/other' })).toHaveLength(0);

    const updated = await client.updateShare(share.id, { expires: '' });
    expect(updated).toMatchObject({ permissions: 1, expires: undefined });

    await client.deleteShare(share.id);
    await expect(client.getShare(share.id)).rejects.toMatchObject({ code: 'REMOTE_NOT_FOUND' });
  });

  it('finds groups', async () => {
    const [group] = await client.searchSharees('devel');
    expect(group).toMatchObject({ kind: 'group', id: 'developers' });
  });
});
