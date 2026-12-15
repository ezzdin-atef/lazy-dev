import { AppError } from '#shared/errors.ts';

const NO_PERMISSION =
  'The key lacks permission here (reading needs s3:ListBucket + s3:GetObject; writing needs s3:PutObject).';
const WRONG_REGION = 'The bucket lives in another region. Set the right region.';

const HINTS: Record<string, string> = {
  InvalidAccessKeyId: 'The access key is not known here. Check the key and that the provider/endpoint is right.',
  SignatureDoesNotMatch: 'The secret key is wrong, or the region does not match the endpoint.',
  NoSuchBucket: 'No bucket with this name at this endpoint. Check the spelling and the region/endpoint.',
  AccessDenied: NO_PERMISSION,
  Forbidden: NO_PERMISSION,
  PermanentRedirect: WRONG_REGION,
  AuthorizationHeaderMalformed: 'The region does not match the bucket. Set the right region.',
  NoSuchKey: 'The file was deleted from the bucket after it was listed.',
  SizeMismatch: 'The transfer was cut short. Run it again to retry.',
};

interface SdkError {
  name?: string;
  message?: string;
  code?: string;
  cause?: { code?: string };
  $metadata?: { httpStatusCode?: number };
}

/** The bytes that arrived are not the bytes that were sent. */
export class SizeMismatchError extends Error {
  constructor(expected: number, got: number) {
    super(`Size mismatch: expected ${expected} bytes, got ${got}`);
    this.name = 'SizeMismatch';
  }
}

export function isRetryable(err: unknown): boolean {
  const { name, $metadata } = err as SdkError;
  if (name === 'AbortError') return false;
  const status = $metadata?.httpStatusCode;
  // Without an HTTP status it was a network error or a cut-off stream.
  return !status || status >= 500 || status === 408 || status === 429;
}

function hintFor(
  name: string,
  code: string,
  message: string,
  status: number | undefined,
  conn: { endpoint?: string | undefined; pathStyle?: boolean },
): string | undefined {
  const mayNeedPathStyle = conn.endpoint && !conn.pathStyle;
  if (HINTS[name]) return HINTS[name];
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    const where = conn.endpoint ? ` of ${conn.endpoint}` : '';
    const extra = mayNeedPathStyle ? ' Self-hosted servers usually need --path-style.' : '';
    return `Cannot resolve the endpoint host${where}. Check the URL and your network.${extra}`;
  }
  if (code === 'ECONNREFUSED') return 'Nothing answered at the endpoint. Is the server running and the port right?';
  if (['ETIMEDOUT', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(code))
    return 'The connection dropped or timed out. Check the endpoint and your network.';
  if (code === 'EPROTO' || /wrong version number/i.test(message))
    return 'The server speaks plain HTTP: use an http:// endpoint.';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code))
    return 'The server TLS certificate is not trusted. Use http:// for a local server, or set NODE_EXTRA_CA_CERTS to its CA file.';
  if (status === 403) return NO_PERMISSION;
  if (status === 301) return WRONG_REGION;
  if (status === 404) return 'Not found: check the bucket name and the endpoint.';
  if (status === 400 && mayNeedPathStyle) return 'Self-hosted servers usually need path-style URLs: add --path-style.';
  return undefined;
}

/** A readable message, plus a hint on how to fix it when the cause is known. */
export function explainS3Error(
  err: unknown,
  conn: { endpoint?: string | undefined; pathStyle?: boolean } = {},
): { message: string; hint?: string } {
  const error = (err ?? {}) as SdkError;
  const name = error.name ?? '';
  const code = error.code ?? error.cause?.code ?? '';
  const status = error.$metadata?.httpStatusCode;
  let message = error.message ?? '';
  if (!message || message === 'UnknownError' || message === name)
    message = `${name || 'Error'}${status ? ` (HTTP ${status})` : ''}`;
  if (code && !message.includes(code)) message += ` (${code})`;
  const hint = hintFor(name, code, message, status, conn);
  return hint ? { message, hint } : { message };
}

export function toS3AppError(title: string, err: unknown, conn: { endpoint?: string | undefined }): AppError {
  const { message, hint } = explainS3Error(err, conn);
  return new AppError('NETWORK', title, { detail: message, cause: err, ...(hint ? { hint } : {}) });
}
