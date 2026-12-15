import tls from 'node:tls';
import { AppError, type ErrorCode } from '#shared/errors.ts';
import { logger } from '../../utils/logger.ts';

// HTTP to a Nextcloud server, with errors explained in plain words.

const USER_AGENT = 'rclone-manager';
const REQUEST_TIMEOUT_MS = 30000;

let caReady = false;
/** Also trust the operating system's certificates (company CAs), as browsers and rclone do. */
function trustSystemCertificates(): void {
  if (caReady) return;
  caReady = true;
  try {
    tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);
  } catch (err) {
    logger.warn('could not load system certificates', err);
  }
}

function networkError(err: unknown, base: string): AppError {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = e.cause?.code ?? '';
  const detail = [code, e.cause?.message ?? e.message].filter(Boolean).join(': ');
  const make = (c: ErrorCode, title: string, hint: string) => new AppError(c, title, { hint, detail, cause: err });
  if (e.name === 'TimeoutError' || /TIMEOUT|ETIMEDOUT/.test(code))
    return make('TIMEOUT', `${base} did not answer in time`, 'Check the address and port, your VPN, or the firewall.');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN')
    return make('HOST_NOT_FOUND', 'Server name could not be resolved', 'Check the address, or connect to the VPN.');
  if (code === 'ECONNREFUSED')
    return make('CONNECTION_REFUSED', 'Connection refused', 'Check the port in the server address.');
  if (/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS/.test(code))
    return make(
      'TLS',
      'The server certificate is not trusted',
      "Install your company's root certificate on this computer, or ask the administrator about it.",
    );
  return make('NETWORK', `Could not reach ${base}`, 'Check the address and your network connection.');
}

interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: URLSearchParams;
  signal?: AbortSignal;
}

export async function request(base: string, path: string, init: RequestOptions = {}): Promise<Response> {
  trustSystemCertificates();
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    return await fetch(`${base}${path}`, {
      ...init,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...init.headers },
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  } catch (err) {
    if (init.signal?.aborted) throw new AppError('CANCELLED', 'Cancelled');
    throw networkError(err, base);
  }
}

export interface OcsBody<T> {
  ocs?: { meta?: { message?: string | null }; data?: T };
}

export function statusError(status: number, message?: string | null): AppError {
  const detail = message || `HTTP ${status}`;
  switch (status) {
    case 401:
      return new AppError('AUTH_FAILED', 'Nextcloud rejected the sign-in', {
        detail,
        hint: 'The app password may have been revoked. Sign in again from the main menu: Connect a server.',
      });
    case 403:
      return new AppError('PERMISSION_DENIED', 'Nextcloud does not allow this', {
        detail,
        hint: 'You may not own this item, or the administrator restricts sharing.',
      });
    case 404:
      return new AppError('REMOTE_NOT_FOUND', 'Not found on Nextcloud', { detail });
    case 429:
      return new AppError('NETWORK', 'Too many requests', { detail, hint: 'Wait a few minutes, then try again.' });
    case 503:
      return new AppError('NETWORK', 'Nextcloud is unavailable', {
        detail,
        hint: 'It may be in maintenance mode. Try again later.',
      });
    default:
      return new AppError('UNKNOWN', 'Nextcloud reported an error', { detail });
  }
}
