/** What went wrong, so callers can react without reading the message. */
export type ErrorCode =
  | 'USAGE'
  | 'RCLONE_NOT_FOUND'
  | 'AUTH_FAILED'
  | 'HOST_KEY'
  | 'TLS'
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

/** An expected problem with a message for people, and optionally a hint on how to fix it. */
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

/** True for Ctrl+C inside an @inquirer prompt or our own cancellations. */
export function isCancel(err: unknown): boolean {
  if (err instanceof AppError) return err.code === 'CANCELLED';
  return err instanceof Error && (err.name === 'ExitPromptError' || err.name === 'AbortPromptError');
}
