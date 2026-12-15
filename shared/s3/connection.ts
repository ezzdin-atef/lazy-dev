import { Option, type Command } from 'commander';
import { z } from 'zod';
import { parseFlag, usageError } from '#shared/cli/options.ts';
import { SavedConnections } from '#shared/storage/saved-connections.ts';
import {
  PROVIDERS,
  PROVIDER_IDS,
  detectProvider,
  normalizeEndpoint,
  providerById,
  regionFromEndpoint,
} from './providers.ts';

const s3ConnectionSchema = z.object({
  provider: z.enum(PROVIDER_IDS),
  /** Undefined = Amazon S3. */
  endpoint: z.string().optional(),
  region: z.string(),
  pathStyle: z.boolean(),
  /** Undefined = use the AWS profile of this computer. */
  accessKeyId: z.string().optional(),
  secretAccessKey: z.string().optional(),
  bucket: z.string().min(1),
  /** Only objects whose key starts with this. */
  prefix: z.string().optional(),
});

/** Everything needed to work in one bucket. */
export type S3Connection = z.infer<typeof s3ConnectionSchema>;
/** A connection that may still miss its bucket or keys. */
export type S3ConnectionDraft = Omit<S3Connection, 'bucket'> & { bucket?: string | undefined };

/** Saved once, used by every S3 tool. */
export function savedS3Connections(): SavedConnections<S3Connection> {
  return new SavedConnections('s3', s3ConnectionSchema);
}

export const s3Url = (conn: { bucket: string; prefix?: string | undefined }): string =>
  `s3://${conn.bucket}/${conn.prefix ?? ''}`;

export const serverName = (conn: { endpoint?: string | undefined; region: string }): string =>
  normalizeEndpoint(conn.endpoint) ?? `Amazon S3 (${conn.region})`;

export const describeConnection = (conn: S3Connection): string =>
  `${providerById(conn.provider)?.name ?? conn.provider} · ${conn.bucket}/${conn.prefix ?? ''}`;

/**
 * One connection on the command line. A tool with two of them uses two sides:
 * `--from-bucket` / FROM_S3_BUCKET and `--to-bucket` / TO_S3_BUCKET.
 */
export interface ConnectionSide {
  /** "Source", "Target". Empty for a tool with a single connection. */
  label: string;
  /** "", "from-", "to-" */
  flagPrefix: string;
  /** "S3_", "FROM_S3_", "TO_S3_" */
  envPrefix: string;
  /** Also accept the standard AWS_* variables. */
  readAwsEnv: boolean;
  /** Treat a plain prefix such as "db" as the folder "db/". */
  prefixIsFolder: boolean;
  /** The tool writes here, so offer to create a bucket. */
  writable: boolean;
}

export type CliValues = Record<string, unknown>;

const camelCase = (flag: string): string => flag.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());

export function addConnectionOptions(program: Command, side: ConnectionSide): Command {
  const add = (flag: string, env: string | undefined, text: string): void => {
    const suffix = env ? ` (env: ${side.envPrefix}${env})` : '';
    program.addOption(
      new Option(`--${side.flagPrefix}${flag}`, `${text}${suffix}`).helpGroup(`${side.label || 'Connection'}:`),
    );
  };
  add('connection <name>', undefined, 'a saved connection; the options below change parts of it');
  add('provider <id>', 'PROVIDER', PROVIDER_IDS.join(' | '));
  add('endpoint <url>', 'ENDPOINT', 'server address, empty = Amazon S3');
  add('region <name>', 'REGION', 'region, e.g. us-east-1 (R2: auto)');
  add('access-key <id>', 'ACCESS_KEY_ID', 'access key ID');
  add('secret-key <key>', 'SECRET_ACCESS_KEY', 'secret access key');
  add('path-style', 'FORCE_PATH_STYLE', 'bucket in the URL path (MinIO and most self-hosted servers)');
  add('bucket <name>', 'BUCKET', 'bucket, or bucket/folder');
  add('prefix <path>', 'PREFIX', 'only files under this folder');
  return program;
}

/** Read one option of a side, e.g. "access-key" -> values.fromAccessKey */
export function sideOption<T = string>(values: CliValues, side: ConnectionSide, flag: string): T | undefined {
  return values[camelCase(`${side.flagPrefix}${flag}`)] as T | undefined;
}

/** "backups" must not also match "backups-old/": a plain name is a folder. */
export function toFolderPrefix(prefix: string | undefined): string | undefined {
  const path = (prefix ?? '').replace(/^\/+/, '');
  if (!path) return undefined;
  return path.endsWith('/') || /\.[a-z0-9]+$/i.test(path) ? path : `${path}/`;
}

/** Combine flags, then the saved connection, then environment variables. */
export function readConnection(
  values: CliValues,
  side: ConnectionSide,
  saved?: S3Connection,
  env: NodeJS.ProcessEnv = process.env,
): S3ConnectionDraft {
  const flag = (name: string) => sideOption(values, side, name);
  // A saved connection is complete, so the environment must not change it.
  const ownEnv = (name: string) => (saved ? undefined : env[`${side.envPrefix}${name}`]);
  const awsEnv = (name: string) => (saved || !side.readAwsEnv ? undefined : env[name]);

  const endpoint =
    flag('endpoint') ??
    saved?.endpoint ??
    ownEnv('ENDPOINT') ??
    awsEnv('AWS_ENDPOINT_URL_S3') ??
    awsEnv('AWS_ENDPOINT_URL');
  const providerId =
    flag('provider') ??
    (flag('endpoint') ? undefined : saved?.provider) ??
    ownEnv('PROVIDER') ??
    detectProvider(endpoint);
  const provider = providerById(providerId);
  if (!provider) {
    throw usageError(
      `Unknown --${side.flagPrefix}provider "${providerId}"`,
      `Use one of: ${PROVIDERS.map((p) => p.id).join(', ')}`,
    );
  }

  let bucket = flag('bucket') ?? saved?.bucket ?? ownEnv('BUCKET');
  // Another bucket on the command line does not keep the folder of the saved one.
  let prefix = flag('prefix') ?? (flag('bucket') ? undefined : saved?.prefix) ?? ownEnv('PREFIX');
  if (bucket?.includes('/')) {
    const [name, ...folder] = bucket.replace(/^s3:\/\//, '').split('/');
    bucket = name;
    prefix ??= folder.join('/');
  }

  return {
    provider: provider.id,
    endpoint,
    region:
      flag('region') ??
      saved?.region ??
      ownEnv('REGION') ??
      regionFromEndpoint(endpoint) ??
      awsEnv('AWS_REGION') ??
      provider.region,
    pathStyle:
      sideOption<boolean>(values, side, 'path-style') ??
      saved?.pathStyle ??
      parseFlag(ownEnv('FORCE_PATH_STYLE')) ??
      provider.pathStyle,
    accessKeyId: flag('access-key') ?? saved?.accessKeyId ?? ownEnv('ACCESS_KEY_ID') ?? awsEnv('AWS_ACCESS_KEY_ID'),
    secretAccessKey:
      flag('secret-key') ?? saved?.secretAccessKey ?? ownEnv('SECRET_ACCESS_KEY') ?? awsEnv('AWS_SECRET_ACCESS_KEY'),
    bucket,
    prefix: side.prefixIsFolder ? toFolderPrefix(prefix) : prefix || undefined,
  };
}

/** Nothing is left to ask. */
export function isComplete(conn: S3ConnectionDraft): conn is S3Connection {
  return Boolean(conn.bucket && (conn.accessKeyId ? conn.secretAccessKey : conn.provider === 'aws'));
}

/** For runs without questions: say exactly which option is missing. */
export function requireComplete(conn: S3ConnectionDraft, side: ConnectionSide): S3Connection {
  const what = side.label ? `${side.label.toLowerCase()} ` : '';
  const hint = (flag: string, env: string) =>
    `Pass --${side.flagPrefix}${flag}, set ${side.envPrefix}${env}, or use --${side.flagPrefix}connection <saved name>.`;
  if (!conn.bucket) throw usageError(`No ${what}bucket`, hint('bucket', 'BUCKET'));
  if (conn.accessKeyId && !conn.secretAccessKey)
    throw usageError(`No ${what}secret key`, hint('secret-key', 'SECRET_ACCESS_KEY'));
  return { ...conn, bucket: conn.bucket };
}
