import { AppError } from '#shared/errors.ts';
import { request, statusError, type OcsBody } from './request.ts';

// Before signing in: find the server, then let the user approve this tool in the browser.

export interface NextcloudServer {
  base: string;
  version: string;
  maintenance: boolean;
  /** The name the administrator gave this cloud, when it is customised. */
  brand: string | undefined;
}

export async function probeNextcloud(base: string): Promise<NextcloudServer> {
  const res = await request(base, '/status.php');
  const status = (await res.json().catch(() => null)) as {
    installed?: boolean;
    maintenance?: boolean;
    versionstring?: string;
  } | null;
  if (status?.installed !== true || !status.versionstring) {
    throw new AppError('INVALID_INPUT', `${base} is not a Nextcloud server`, {
      detail: `status.php answered HTTP ${res.status}`,
      hint: 'Copy the address from your browser while your files are open.',
    });
  }
  let brand: string | undefined;
  try {
    const caps = await request(base, '/ocs/v2.php/cloud/capabilities?format=json', {
      headers: { 'OCS-APIRequest': 'true' },
    });
    const body = (await caps.json()) as OcsBody<{ capabilities?: { theming?: { name?: string } } }>;
    const name = body.ocs?.data?.capabilities?.theming?.name?.trim();
    if (name && name !== 'Nextcloud') brand = name;
  } catch {
    /* only used to suggest a name */
  }
  return { base, version: status.versionstring, maintenance: status.maintenance === true, brand };
}

export interface LoginFlow {
  loginUrl: string;
  pollUrl: string;
  token: string;
}

/**
 * Keep path and query but force the server the user entered. Behind a reverse proxy Nextcloud often reports
 * the wrong host or port, and the one-time token must never go to another host.
 */
function onServer(base: string, reported: string): string {
  const u = new URL(reported, base);
  return `${new URL(base).origin}${u.pathname}${u.search}`;
}

/** Login Flow v2: the user approves in the browser and the server issues an app password for this tool. */
export async function startLogin(base: string, signal?: AbortSignal): Promise<LoginFlow> {
  const res = await request(base, '/index.php/login/v2', { method: 'POST', ...(signal ? { signal } : {}) });
  const body = (await res.json().catch(() => null)) as {
    login?: string;
    poll?: { token?: string; endpoint?: string };
  } | null;
  if (!res.ok || !body?.login || !body.poll?.token || !body.poll.endpoint) {
    throw new AppError('AUTH_FAILED', 'This server does not offer browser sign-in', {
      detail: `HTTP ${res.status}`,
      hint: 'Create an app password on the website (Settings > Security) and connect with that instead.',
    });
  }
  return {
    loginUrl: onServer(base, body.login),
    pollUrl: onServer(base, body.poll.endpoint),
    token: body.poll.token,
  };
}

/** Wait until the user approves. The server answers 404 until then. */
export async function waitForLogin(
  flow: LoginFlow,
  opts: { signal?: AbortSignal; timeoutMs?: number; intervalMs?: number } = {},
): Promise<{ login: string; password: string }> {
  const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60000);
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) throw new AppError('CANCELLED', 'Cancelled');
    try {
      const res = await request(flow.pollUrl, '', {
        method: 'POST',
        body: new URLSearchParams({ token: flow.token }),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (res.ok) {
        const body = (await res.json()) as { loginName?: string; appPassword?: string };
        if (body.loginName && body.appPassword) return { login: body.loginName, password: body.appPassword };
        throw new AppError('AUTH_FAILED', 'Nextcloud did not return an app password');
      }
      await res.body?.cancel();
      if (res.status !== 404 && res.status !== 429 && res.status < 500) throw statusError(res.status);
    } catch (err) {
      // A short network drop while the user is in the browser should not lose the sign-in.
      if (!(err instanceof AppError) || (err.code !== 'NETWORK' && err.code !== 'TIMEOUT')) throw err;
    }
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 2000));
  }
  throw new AppError('TIMEOUT', 'The sign-in was not approved in time', { hint: 'Run the command again.' });
}
