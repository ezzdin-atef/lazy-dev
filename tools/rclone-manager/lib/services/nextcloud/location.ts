import crypto from 'node:crypto';
import { AppError } from '#shared/errors.ts';
import { normalizeRemotePath } from '../../utils/paths.ts';

// Where a Nextcloud remote points, and how that is written in the rclone config.

/** Where a Nextcloud remote points: the server, the account, and the folder used as the remote's root. */
export interface NextcloudLocation {
  /** Server address without a trailing slash, e.g. https://cloud.example.com:8443 */
  base: string;
  /** Account id used in WebDAV paths. Undefined for the legacy /remote.php/webdav address. */
  userId: string | undefined;
  /** "" or "/sub/folder": set when the remote's URL points inside the account. */
  rootDir: string;
}

export interface NextcloudCredentials {
  base: string;
  login: string;
  /** Plain-text app password. In memory only: never log, print or pass as a process argument. */
  password: string;
}

export type NextcloudConnection = NextcloudLocation & NextcloudCredentials;

/** First path segments that belong to Nextcloud itself, not to the folder it is installed in. */
const ROUTES = new Set([
  'index.php',
  'remote.php',
  'public.php',
  'status.php',
  'ocs',
  'apps',
  'login',
  'settings',
  's',
  'f',
]);

/** Accept whatever people paste (host, web page address, WebDAV URL) and return the server address. */
export function parseServerUrl(input: string): string {
  const raw = input.trim();
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (!url?.hostname || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new AppError('INVALID_INPUT', `"${raw}" is not a server address`, {
      hint: 'Use something like https://cloud.example.com (any page address from your browser works too).',
    });
  }
  const segments = url.pathname.split('/').filter(Boolean);
  const cut = segments.findIndex((s) => ROUTES.has(s));
  const install = cut < 0 ? segments : segments.slice(0, cut);
  return `${url.origin}${install.map((s) => `/${s}`).join('')}`;
}

export function webdavUrl(base: string, userId: string): string {
  return `${base}/remote.php/dav/files/${encodeURIComponent(userId)}/`;
}

/** Read a Nextcloud location from an rclone config section. Undefined when the remote is not Nextcloud. */
export function nextcloudLocation(cfg: Record<string, unknown>): NextcloudLocation | undefined {
  if (cfg.type !== 'webdav' || cfg.vendor !== 'nextcloud' || typeof cfg.url !== 'string') return undefined;
  const m = /^(https?:\/\/.*?)\/remote\.php\/(?:dav\/files\/([^/]+)|webdav)(\/.*)?$/i.exec(cfg.url);
  if (!m) return undefined;
  try {
    const sub = normalizeRemotePath(decodeURIComponent(m[3] ?? ''));
    return {
      base: m[1]!,
      userId: m[2] === undefined ? undefined : decodeURIComponent(m[2]),
      rootDir: sub === '/' ? '' : sub,
    };
  } catch {
    return undefined; // malformed percent-encoding
  }
}

/** A path on the remote -> the path Nextcloud's sharing API expects (absolute inside the account). */
export function accountPath(loc: Pick<NextcloudLocation, 'rootDir'>, remotePath: string): string {
  return normalizeRemotePath(`${loc.rootDir}/${normalizeRemotePath(remotePath)}`) || '/';
}

// rclone's published obscuring key (fs/config/obscure). It is not a secret: obscuring is not encryption.
const OBSCURE_KEY = Buffer.from('9c935b48730a554d6bfd7c63c886a92bd390198eb8128afbf4de162b8b95f638', 'hex');

/** Undo `rclone obscure`. Done here because `rclone reveal` takes the value as a visible process argument. */
export function revealObscured(value: string): string {
  const data = Buffer.from(value, 'base64url');
  if (data.length < 16) throw new AppError('INVALID_CONFIG', 'The saved password in the rclone config is not readable');
  const decipher = crypto.createDecipheriv('aes-256-ctr', OBSCURE_KEY, data.subarray(0, 16));
  return Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]).toString('utf8');
}
