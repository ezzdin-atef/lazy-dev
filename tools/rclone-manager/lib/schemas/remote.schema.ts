import { z } from 'zod';

/** Rclone remote names: letters, digits, _ - . + @ and spaces; must not start with - or space, nor end with space. */
export const remoteNameSchema = z
  .string()
  .trim()
  .min(1, 'Name is required')
  .max(80)
  .regex(/^[\w.+@][\w.+@ -]*(?<! )$/u, 'Use letters, digits, spaces and _ - . + @ (cannot start with - or a space)');

const hostRe =
  /^(?:\[[0-9a-f:.]+\]|[0-9a-f:]+:[0-9a-f:.]*|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)$/i;

export const authMethodSchema = z.enum(['password', 'key', 'agent']);
export type AuthMethod = z.infer<typeof authMethodSchema>;

export const hostKeyModeSchema = z.enum(['known_hosts', 'none']);

export const sftpRemoteInputSchema = z
  .object({
    name: remoteNameSchema,
    host: z.string().trim().min(1, 'Host is required').regex(hostRe, 'Enter a hostname or IP address'),
    port: z.number().int().min(1).max(65535).default(22),
    user: z.string().trim().min(1, 'Username is required').max(128),
    auth: authMethodSchema,
    /** Plain text, only ever sent to rclone over its local API; never logged or stored by this app. */
    password: z.string().optional(),
    keyFile: z.string().optional(),
    keyFilePassphrase: z.string().optional(),
    defaultDir: z.string().optional(),
    hostKey: hostKeyModeSchema.default('known_hosts'),
    knownHostsFile: z.string().optional(),
    advanced: z.record(z.string(), z.string()).default({}),
  })
  .superRefine((v, ctx) => {
    if (v.auth === 'password' && !v.password) {
      ctx.addIssue({ code: 'custom', path: ['password'], message: 'Password is required for password authentication' });
    }
    if (v.auth === 'key' && !v.keyFile) {
      ctx.addIssue({ code: 'custom', path: ['keyFile'], message: 'Private key path is required' });
    }
    if (v.hostKey === 'known_hosts' && !v.knownHostsFile) {
      ctx.addIssue({ code: 'custom', path: ['knownHostsFile'], message: 'known_hosts file path is required' });
    }
  });
export type SftpRemoteInput = z.infer<typeof sftpRemoteInputSchema>;

export interface NextcloudRemoteInput {
  name: string;
  /** WebDAV address of the account's files. */
  url: string;
  user: string;
  /** Plain-text app password, only ever sent to rclone over its local API. */
  password: string;
}

/** Config keys that hold secrets. Their values are never shown, logged or put in process arguments. */
export const SECRET_KEY_RE = /pass|secret|token|key_pem|private|bearer|session|sas_url|credentials|service_account/i;

export function isSecretKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}
