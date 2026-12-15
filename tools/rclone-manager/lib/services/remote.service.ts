import {
  isSecretKey,
  remoteNameSchema,
  sftpRemoteInputSchema,
  type NextcloudRemoteInput,
  type SftpRemoteInput,
} from '../schemas/remote.schema.ts';
import { AppError } from '#shared/errors.ts';
import { logger } from '../utils/logger.ts';
import {
  nextcloudLocation,
  revealObscured,
  type NextcloudConnection,
  type NextcloudLocation,
} from './nextcloud/location.ts';
import type { RcloneService } from './rclone.service.ts';

export type RemoteConfig = Record<string, string> & { type: string };

export interface RemoteInfo {
  name: string;
  type: string;
  host: string | undefined;
  port: string | undefined;
  user: string | undefined;
  /** Config values with every secret replaced by "(set)". Safe to print. */
  safeConfig: Record<string, string>;
  hasPassword: boolean;
  hasKeyFile: boolean;
  usesAgent: boolean;
  /** Set when the remote is a Nextcloud account. */
  nextcloud: NextcloudLocation | undefined;
}

/** Turn a raw rclone config section into something safe to display. */
export function toRemoteInfo(name: string, cfg: Record<string, unknown>): RemoteInfo {
  const safeConfig: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg)) {
    const value = typeof v === 'string' ? v : JSON.stringify(v);
    safeConfig[k] = isSecretKey(k) && k !== 'ask_password' ? (value ? '(set)' : '') : value;
  }
  const str = (k: string) => (typeof cfg[k] === 'string' && cfg[k] !== '' ? (cfg[k] as string) : undefined);
  const web = str('type') === 'webdav' ? URL.parse(str('url') ?? '') : null;
  return {
    name,
    type: str('type') ?? 'unknown',
    host: web?.hostname || (str('host') ?? str('endpoint') ?? str('url') ?? str('server')),
    port: web?.port || (str('port') ?? (str('type') === 'sftp' ? '22' : undefined)),
    user: str('user') ?? str('username'),
    safeConfig,
    hasPassword: Boolean(str('pass')),
    hasKeyFile: Boolean(str('key_file') || str('key_pem')),
    usesAgent: str('key_use_agent') === 'true',
    nextcloud: nextcloudLocation(cfg),
  };
}

/** Build the rclone sftp parameters for a new or edited remote. Plain-text secrets are obscured by rclone itself. */
export function sftpParameters(input: SftpRemoteInput): Record<string, string> {
  const params: Record<string, string> = {
    host: input.host,
    user: input.user,
    port: String(input.port),
  };
  if (input.auth === 'password') {
    params.pass = input.password ?? '';
    params.key_file = '';
    params.key_use_agent = 'false';
  } else if (input.auth === 'key') {
    params.key_file = input.keyFile ?? '';
    params.key_file_pass = input.keyFilePassphrase ?? '';
    params.key_use_agent = 'false';
    params.pass = '';
  } else {
    params.key_use_agent = 'true';
    params.pass = '';
    params.key_file = '';
  }
  params.known_hosts_file = input.hostKey === 'known_hosts' ? (input.knownHostsFile ?? '') : '';
  for (const [k, v] of Object.entries(input.advanced)) params[k] = v;
  return params;
}

/**
 * Remotes live in rclone's own config file. This service reads it with `rclone config dump`
 * and changes it through rclone's API, so encrypted configs and every backend keep working.
 */
export class RemoteService {
  private readonly rclone: RcloneService;

  constructor(rclone: RcloneService) {
    this.rclone = rclone;
  }

  /** Raw config, secrets included (obscured by rclone). Never print this directly — use toRemoteInfo. */
  async dump(): Promise<Record<string, RemoteConfig>> {
    return this.rclone.json<Record<string, RemoteConfig>>(['config', 'dump'], { timeoutMs: 30000 });
  }

  async list(): Promise<RemoteInfo[]> {
    const cfg = await this.dump();
    return Object.entries(cfg)
      .map(([name, c]) => toRemoteInfo(name, c))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(name: string): Promise<RemoteInfo> {
    const cfg = await this.dump();
    const c = cfg[name];
    if (!c) {
      throw new AppError('REMOTE_UNKNOWN', `There is no remote called "${name}"`, {
        hint: `Configured remotes: ${Object.keys(cfg).join(', ') || '(none)'}`,
      });
    }
    return toRemoteInfo(name, c);
  }

  async exists(name: string): Promise<boolean> {
    return Object.hasOwn(await this.dump(), name);
  }

  async createSftp(raw: SftpRemoteInput): Promise<void> {
    const input = sftpRemoteInputSchema.parse(raw);
    if (await this.exists(input.name))
      throw new AppError('INVALID_INPUT', `A remote called "${input.name}" already exists`);
    const parameters = sftpParameters(input);
    // Drop empty values on create so rclone defaults apply.
    for (const k of Object.keys(parameters))
      if (parameters[k] === '' || parameters[k] === 'false') delete parameters[k];
    await this.rclone.withRc((call) =>
      call('config/create', {
        name: input.name,
        type: 'sftp',
        parameters,
        opt: { nonInteractive: true, obscure: true },
      }),
    );
    logger.info(`created sftp remote "${input.name}" (${input.user}@${input.host}:${input.port}, auth=${input.auth})`);
  }

  /** Create a Nextcloud remote, or replace the sign-in of an existing one. */
  async saveNextcloud(input: NextcloudRemoteInput): Promise<void> {
    const name = remoteNameSchema.parse(input.name);
    const parameters = { url: input.url, vendor: 'nextcloud', user: input.user, pass: input.password };
    if (await this.exists(name)) return this.update(name, parameters);
    await this.rclone.withRc((call) =>
      call('config/create', { name, type: 'webdav', parameters, opt: { nonInteractive: true, obscure: true } }),
    );
    logger.info(`created nextcloud remote "${name}"`);
  }

  /** Connection details for the Nextcloud API, password included. Never print or log the result. */
  async nextcloud(name: string): Promise<NextcloudConnection> {
    const { nextcloud: location } = await this.get(name);
    if (!location) {
      throw new AppError('INVALID_INPUT', `"${name}" is not a Nextcloud remote`, {
        hint: 'Add one from the main menu: Connect a server.',
      });
    }
    const cfg = (await this.dump())[name];
    if (!cfg?.user || !cfg.pass) {
      throw new AppError('INVALID_CONFIG', `"${name}" has no saved sign-in`, {
        hint: 'Sign in again from the main menu: Connect a server.',
      });
    }
    return { ...location, login: cfg.user, password: revealObscured(cfg.pass) };
  }

  /** Update parameters. Values for secret keys must be plain text; rclone obscures them. Empty string clears a value. */
  async update(name: string, parameters: Record<string, string>): Promise<void> {
    if (!(await this.exists(name))) throw new AppError('REMOTE_UNKNOWN', `There is no remote called "${name}"`);
    await this.rclone.withRc((call) =>
      call('config/update', { name, parameters, opt: { nonInteractive: true, obscure: true } }),
    );
    logger.info(`updated remote "${name}" keys: ${Object.keys(parameters).join(', ')}`);
  }

  /** rclone has no rename command: copy the section (secrets stay obscured, no re-obscuring) then delete the old one. */
  async rename(oldName: string, newName: string): Promise<void> {
    const cfg = await this.dump();
    const section = cfg[oldName];
    if (!section) throw new AppError('REMOTE_UNKNOWN', `There is no remote called "${oldName}"`);
    if (cfg[newName]) throw new AppError('INVALID_INPUT', `A remote called "${newName}" already exists`);
    const { type, ...parameters } = section;
    await this.rclone.withRc(async (call) => {
      await call('config/create', { name: newName, type, parameters, opt: { nonInteractive: true, noObscure: true } });
      await call('config/delete', { name: oldName });
    });
    logger.info(`renamed remote "${oldName}" -> "${newName}"`);
  }

  async delete(name: string): Promise<void> {
    await this.rclone.withRc((call) => call('config/delete', { name }));
    logger.info(`deleted remote "${name}"`);
  }
}
