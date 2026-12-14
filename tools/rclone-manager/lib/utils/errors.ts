export type ErrorCode =
  | 'RCLONE_NOT_FOUND'
  | 'AUTH_FAILED'
  | 'HOST_KEY'
  | 'CONNECTION_REFUSED'
  | 'TIMEOUT'
  | 'HOST_NOT_FOUND'
  | 'NETWORK'
  | 'PERMISSION_DENIED'
  | 'LOCAL_NOT_FOUND'
  | 'REMOTE_NOT_FOUND'
  | 'DISK_FULL'
  | 'UNSUPPORTED_FLAG'
  | 'CANCELLED'
  | 'INVALID_CONFIG'
  | 'CONFIG_ENCRYPTED'
  | 'REMOTE_UNKNOWN'
  | 'INVALID_INPUT'
  | 'DOWNLOAD_FAILED'
  | 'CHECKSUM_MISMATCH'
  | 'NOT_INTERACTIVE'
  | 'UNKNOWN';

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly hint: string | undefined;
  readonly detail: string | undefined;

  constructor(code: ErrorCode, message: string, opts: { hint?: string; detail?: string; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'AppError';
    this.code = code;
    this.hint = opts.hint;
    this.detail = opts.detail;
  }
}

interface Rule {
  code: ErrorCode;
  test: RegExp;
  title: string;
  hint: string;
}

/** Ordered: the first match wins, so more specific rules come first. */
const RULES: Rule[] = [
  {
    code: 'CONFIG_ENCRYPTED',
    test: /unable to decrypt configuration|not allowed to ask for password|couldn't decrypt configuration|config file is encrypted/i,
    title: 'The rclone configuration is encrypted',
    hint: 'Enter the configuration password when asked, or set RCLONE_CONFIG_PASS in your environment.',
  },
  {
    code: 'HOST_KEY',
    test: /knownhosts|host key mismatch|key is unknown|ssh: handshake failed: .*host key|REMOTE HOST IDENTIFICATION HAS CHANGED/i,
    title: 'SSH host key verification failed',
    hint:
      'The server key is not in your known_hosts file or has changed. Connect once with `ssh user@host` to ' +
      'trust it, or check with the server admin before trusting a changed key.',
  },
  {
    code: 'AUTH_FAILED',
    test: /unable to authenticate|permission denied \(publickey|authentication failed|no supported methods remain|incorrect password|bad decrypt|x509: certificate signed by unknown|failed to parse private key|passphrase protected/i,
    title: 'Authentication failed',
    hint: 'Check the username, password or private key (and its passphrase) in "Manage remote servers > Edit".',
  },
  {
    code: 'REMOTE_UNKNOWN',
    test: /didn't find section in config file|couldn't find section|config file .* not found|NewFs: didn't find section/i,
    title: 'Remote not found in the rclone configuration',
    hint: 'Run "Manage remote servers" to see configured remotes, or check the rclone config path in Settings.',
  },
  {
    code: 'CONNECTION_REFUSED',
    test: /connection refused|actively refused|ECONNREFUSED/i,
    title: 'Connection refused',
    hint: 'The server is reachable but nothing is listening on that port. Check the SSH port and that sshd is running.',
  },
  {
    code: 'HOST_NOT_FOUND',
    test: /no such host|getaddrinfo|ENOTFOUND|name resolution|could not resolve/i,
    title: 'Host name could not be resolved',
    hint: 'Check the hostname for typos, your DNS, or whether you need a VPN.',
  },
  {
    code: 'TIMEOUT',
    test: /i\/o timeout|timed out|deadline exceeded|ETIMEDOUT|connection attempt failed because the connected party did not properly respond/i,
    title: 'Connection timed out',
    hint: 'The server did not answer in time. Check VPN/firewall rules, or raise the connection timeout in advanced settings.',
  },
  {
    code: 'DISK_FULL',
    test: /no space left on device|not enough space on the disk|disk quota exceeded|ENOSPC/i,
    title: 'Not enough disk space',
    hint: 'Free up space on the destination, or transfer fewer files.',
  },
  {
    code: 'PERMISSION_DENIED',
    test: /permission denied|access is denied|EACCES|EPERM|operation not permitted/i,
    title: 'Permission denied',
    hint: 'Your user cannot read or write that location. Pick another directory or fix its permissions.',
  },
  {
    code: 'REMOTE_NOT_FOUND',
    test: /directory not found|object not found|file does not exist|no such file or directory|not found/i,
    title: 'File or directory not found',
    hint: 'The path does not exist. Browse to pick it, or create the directory first.',
  },
  {
    code: 'NETWORK',
    test: /connection reset|broken pipe|unexpected EOF|connection lost|network is unreachable|ECONNRESET|EPIPE/i,
    title: 'The network connection was interrupted',
    hint: 'Retry the transfer. Files that already arrived complete are skipped automatically.',
  },
  {
    code: 'UNSUPPORTED_FLAG',
    test: /unknown flag|unknown shorthand flag|flag provided but not defined/i,
    title: 'Your rclone version does not support an option',
    hint: 'Update rclone (Settings > Install / update rclone) or turn off that advanced option.',
  },
];

export interface ClassifiedError {
  code: ErrorCode;
  title: string;
  hint: string;
  /** The most relevant raw line from rclone (secrets are never in it: they are not passed as arguments). */
  detail: string;
}

/** Turn rclone stderr / error text into a friendly title and suggested solution. */
export function classifyRcloneError(text: string): ClassifiedError {
  const detail = pickRelevantLine(text);
  for (const rule of RULES) {
    if (rule.test.test(text)) return { code: rule.code, title: rule.title, hint: rule.hint, detail };
  }
  return {
    code: 'UNKNOWN',
    title: 'rclone reported an error',
    hint: 'See the details below. Run `rclone-manager doctor` to check your setup.',
    detail,
  };
}

function pickRelevantLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      if (l.startsWith('{')) {
        try {
          const j = JSON.parse(l) as { msg?: string; level?: string; object?: string };
          if (j.level && !/error|critical|fatal/i.test(j.level)) return '';
          return [j.object, j.msg].filter(Boolean).join(': ');
        } catch {
          return l;
        }
      }
      return l;
    })
    .filter(Boolean);
  const errorLine = [...lines].reverse().find((l) => /error|failed|fatal|denied|refused|timeout/i.test(l));
  return (errorLine ?? lines.at(-1) ?? '').slice(0, 500);
}

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof Error) {
    const c = classifyRcloneError(err.message);
    return new AppError(c.code === 'UNKNOWN' ? 'UNKNOWN' : c.code, c.code === 'UNKNOWN' ? err.message : c.title, {
      hint: c.code === 'UNKNOWN' ? undefined : c.hint,
      detail: c.code === 'UNKNOWN' ? undefined : c.detail,
      cause: err,
    });
  }
  return new AppError('UNKNOWN', String(err));
}

/** True for Ctrl+C inside an @inquirer prompt or our own cancellations. */
export function isCancel(err: unknown): boolean {
  if (err instanceof AppError) return err.code === 'CANCELLED';
  return err instanceof Error && (err.name === 'ExitPromptError' || err.name === 'AbortPromptError');
}
