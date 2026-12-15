import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppContext } from '../../app/context.ts';
import {
  remoteNameSchema,
  sftpRemoteInputSchema,
  type AuthMethod,
  type SftpRemoteInput,
} from '../../schemas/remote.schema.ts';
import type { RemoteInfo } from '../../services/remote.service.ts';
import { AppError } from '#shared/errors.ts';
import { cleanLocalPath, normalizeRemotePath } from '../../utils/paths.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, out } from '#shared/ui/theme.ts';
import { offerConnectionTest } from '../menus/test.menu.ts';
import { ask, askNumber, askSecret, askYesNo, choose } from '#shared/ui/prompts.ts';
import { connectNextcloud } from './nextcloud-form.ts';

export const CREDENTIALS_NOTE = [
  `${c.bold('How rclone stores your password')}`,
  `  ${c.accent('Obscured')} (always): rclone scrambles passwords in its config file so they are not readable at a`,
  '  glance. This is NOT encryption — anyone who can read the file can recover them.',
  `  ${c.accent('Encrypted config')} (optional): run ${c.bold('rclone config')} and choose "Set configuration password"`,
  '  to encrypt the whole config file. rclone-manager will then ask for that password once per session.',
  '  SSH keys or an SSH agent avoid storing a password at all. For Nextcloud an app password is stored, never',
  '  your real one; you can revoke it any time on the website under Settings > Security.',
].join('\n');

function defaultKnownHosts(): string {
  return path.join(os.homedir(), '.ssh', 'known_hosts');
}

function sshKeyCandidates(): string[] {
  const dir = path.join(os.homedir(), '.ssh');
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /^id_[a-z0-9_]+$/i.test(f) || f.endsWith('.pem') || f.endsWith('.ppk') || f.endsWith('.key'))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

async function askKeyFile(current?: string): Promise<string> {
  const keys = sshKeyCandidates();
  if (keys.length) {
    const picked = await choose<string>(
      'Private key file',
      [...keys.map((k) => ({ name: k, value: k })), { name: 'Another file…', value: '' }],
      current && keys.includes(current) ? { default: current } : {},
    );
    if (picked) return picked;
  }
  const p = cleanLocalPath(
    await ask('Path to the private key file:', {
      required: true,
      ...(current ? { default: current } : {}),
      validate: (v) => (fs.existsSync(cleanLocalPath(v)) ? true : 'File not found'),
    }),
  );
  if (p.toLowerCase().endsWith('.ppk'))
    out.warn('PuTTY .ppk keys are not supported by rclone. Convert it with PuTTYgen (Export OpenSSH key).');
  return p;
}

async function askHostKey(current?: string): Promise<{ hostKey: 'known_hosts' | 'none'; knownHostsFile?: string }> {
  const kh = defaultKnownHosts();
  const mode = await choose<'known_hosts' | 'custom' | 'none'>(
    'SSH host key verification',
    [
      {
        name: `Verify with my known_hosts file ${c.dim(`(${kh})`)}`,
        value: 'known_hosts',
        description: 'Recommended. Connect once with `ssh user@host` so the server key is recorded.',
      },
      { name: 'Verify with another known_hosts file…', value: 'custom' },
      {
        name: c.warn('Do not verify (not recommended)'),
        value: 'none',
        description: 'Accepts any server key, so a man-in-the-middle could intercept the connection.',
      },
    ],
    { default: current === undefined || current === kh ? 'known_hosts' : current ? 'custom' : 'none' },
  );
  if (mode === 'none') return { hostKey: 'none' };
  if (mode === 'known_hosts') {
    if (!fs.existsSync(kh))
      out.warn(`${kh} does not exist yet. Run \`ssh user@host\` once to create it, or the connection test will fail.`);
    return { hostKey: 'known_hosts', knownHostsFile: kh };
  }
  return {
    hostKey: 'known_hosts',
    knownHostsFile: cleanLocalPath(
      await ask('known_hosts file path:', { required: true, ...(current ? { default: current } : {}) }),
    ),
  };
}

async function askAdvanced(): Promise<Record<string, string>> {
  const advanced: Record<string, string> = {};
  if (!(await askYesNo('Configure advanced SFTP options?', false))) return advanced;
  if (await askYesNo('Disable remote checksums (md5sum/sha1sum over SSH)? Choose yes for SFTP-only servers.', false)) {
    advanced.disable_hashcheck = 'true';
  }
  const shell = await choose('Remote shell type', [
    { name: 'Auto-detect', value: '' },
    { name: 'Unix (bash/sh)', value: 'unix' },
    { name: 'PowerShell (Windows server)', value: 'powershell' },
    { name: 'cmd (Windows server)', value: 'cmd' },
    { name: 'None (SFTP only, no shell access)', value: 'none' },
  ]);
  if (shell) advanced.shell_type = shell;
  const idle = await ask('Idle connection timeout (e.g. 60s, 0 to keep open):', { default: '60s' });
  if (idle && idle !== '60s') advanced.idle_timeout = idle;
  if (!(await askYesNo('Set file modification times on upload?', true))) advanced.set_modtime = 'false';
  return advanced;
}

/** Guided creation of a remote. Returns the new remote name. */
export async function createRemoteInteractive(ctx: AppContext): Promise<string> {
  const kind = await choose('What do you want to connect to?', [
    { name: 'Nextcloud', value: 'nextcloud' as const, description: 'Sign in with your browser' },
    { name: 'SFTP server', value: 'sftp' as const, description: 'Any server you can reach with SSH' },
  ]);
  return kind === 'nextcloud' ? (await connectNextcloud(ctx)).name : createSftpInteractive(ctx);
}

async function createSftpInteractive(ctx: AppContext): Promise<string> {
  out.heading('New SFTP server');
  out.line(c.dim(CREDENTIALS_NOTE));
  out.line();
  const existing = new Set(Object.keys(await ctx.remotes.dump()));
  const name = await ask('Name for this server (e.g. "Prod Web"):', {
    required: true,
    validate: (v) => {
      const r = remoteNameSchema.safeParse(v);
      if (!r.success) return r.error.issues[0]?.message ?? 'Invalid name';
      return existing.has(v.trim()) ? 'A remote with this name already exists' : true;
    },
  });
  const host = await ask('Hostname or IP address:', { required: true });
  const port = await askNumber('SSH port:', { default: 22, min: 1, max: 65535 });
  const user = await ask('Username:', { required: true, default: os.userInfo().username });
  const auth = await choose<AuthMethod>('Authentication method', [
    { name: 'Password', value: 'password' },
    { name: 'SSH private key', value: 'key' },
    { name: 'SSH agent (keys loaded in ssh-agent / Pageant-compatible agent)', value: 'agent' },
  ]);
  const input: Partial<SftpRemoteInput> = { name, host, port, user, auth, advanced: {} };
  if (auth === 'password') {
    input.password = await askSecret('Password (hidden):', { required: true });
  } else if (auth === 'key') {
    input.keyFile = await askKeyFile();
    const pp = await askSecret('Key passphrase (hidden, leave empty if none):');
    if (pp) input.keyFilePassphrase = pp;
  }
  const defaultDir = await ask('Default remote directory (optional, e.g. /var/www):');
  if (defaultDir) input.defaultDir = normalizeRemotePath(defaultDir);
  Object.assign(input, await askHostKey());
  input.advanced = await askAdvanced();

  const parsed = sftpRemoteInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError('INVALID_INPUT', 'Some answers are not valid', {
      detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    });
  }
  await withSpinner('Saving remote to the rclone config', () => ctx.remotes.createSftp(parsed.data), {
    success: `Remote "${name}" created`,
  });
  if (parsed.data.defaultDir) ctx.settings.setRemoteMeta(name, { defaultDir: parsed.data.defaultDir });
  await offerConnectionTest(ctx, name);
  return name;
}

/** Edit an existing remote. SFTP gets a guided form; other backends can edit plain keys. */
export async function editRemoteInteractive(ctx: AppContext, info: RemoteInfo): Promise<void> {
  const meta = ctx.settings.remoteMeta(info.name);
  if (info.nextcloud) {
    const what = await choose('What do you want to change?', [
      { name: 'Default directory', value: 'dir' as const },
      { name: 'Sign in again', value: 'login' as const },
    ]);
    if (what === 'login') {
      await connectNextcloud(ctx, { server: info.nextcloud.base, name: info.name, replace: true });
      return;
    }
    const d = await ask('Default remote directory (empty for the top folder):', { default: meta.defaultDir ?? '' });
    ctx.settings.setRemoteMeta(info.name, { defaultDir: normalizeRemotePath(d) || undefined });
    return;
  }
  if (info.type !== 'sftp') {
    out.info(
      `"${info.name}" is a ${info.type} remote. Only its default directory can be edited here; use \`rclone config\` for the rest.`,
    );
    const d = await ask('Default remote directory:', { default: meta.defaultDir ?? '' });
    ctx.settings.setRemoteMeta(info.name, { defaultDir: d ? normalizeRemotePath(d) : undefined });
    return;
  }
  const cfg = info.safeConfig;
  const params: Record<string, string> = {};
  const host = await ask('Hostname or IP address:', { required: true, default: info.host ?? '' });
  if (host !== info.host) params.host = host;
  const port = await askNumber('SSH port:', { default: Number(info.port ?? 22), min: 1, max: 65535 });
  if (String(port) !== (cfg.port ?? '22')) params.port = String(port);
  const user = await ask('Username:', { required: true, default: info.user ?? '' });
  if (user !== info.user) params.user = user;

  const currentAuth: AuthMethod = info.usesAgent ? 'agent' : info.hasKeyFile ? 'key' : 'password';
  const auth = await choose<AuthMethod>(
    'Authentication method',
    [
      { name: 'Password', value: 'password' },
      { name: 'SSH private key', value: 'key' },
      { name: 'SSH agent', value: 'agent' },
    ],
    { default: currentAuth },
  );
  if (auth === 'password') {
    const keep = currentAuth === 'password' && info.hasPassword && (await askYesNo('Keep the current password?', true));
    if (!keep) params.pass = await askSecret('New password (hidden):', { required: true });
    if (currentAuth !== 'password') Object.assign(params, { key_file: '', key_use_agent: 'false' });
  } else if (auth === 'key') {
    params.key_file = await askKeyFile(cfg.key_file);
    if (await askYesNo('Change the key passphrase?', false))
      params.key_file_pass = await askSecret('Key passphrase (hidden, empty for none):');
    Object.assign(params, { key_use_agent: 'false', pass: '' });
    if (params.key_file === cfg.key_file) delete params.key_file;
  } else {
    Object.assign(params, { key_use_agent: 'true', pass: '', key_file: '' });
  }
  const hk = await askHostKey(cfg.known_hosts_file ?? '');
  const khValue = hk.hostKey === 'known_hosts' ? (hk.knownHostsFile ?? '') : '';
  if (khValue !== (cfg.known_hosts_file ?? '')) params.known_hosts_file = khValue;

  const d = await ask('Default remote directory (optional):', { default: meta.defaultDir ?? '' });
  ctx.settings.setRemoteMeta(info.name, { defaultDir: d ? normalizeRemotePath(d) : undefined });

  if (Object.keys(params).length === 0) {
    out.info('No connection settings changed.');
    return;
  }
  await withSpinner('Updating the rclone config', () => ctx.remotes.update(info.name, params), {
    success: `Remote "${info.name}" updated`,
  });
  await offerConnectionTest(ctx, info.name);
}
