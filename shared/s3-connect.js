// Getting an S3 connection (provider, endpoint, keys, bucket, folder) from flags, env or an
// interactive wizard. Used by every S3 tool; a tool with two connections (source/target)
// uses a flag prefix ("from-", "to-") and an env prefix ("FROM_S3_", "TO_S3_").

import { ask, askHidden, choose, confirm } from './prompt.js';
import { spinner } from './progress.js';
import {
  PROVIDERS,
  accountFromEndpoint,
  createBucket,
  detectProvider,
  explainError,
  listBuckets,
  makeClient,
  normalizeEndpoint,
  providerById,
  regionFromEndpoint,
} from './s3.js';
import { c, log, section } from './util.js';

const FIELDS = ['provider', 'endpoint', 'region', 'access-key', 'secret-key', 'path-style', 'bucket', 'prefix'];

// parseArgs options for one connection, e.g. connectionOptions('from-') -> --from-endpoint, ...
export function connectionOptions(prefix = '') {
  return Object.fromEntries(FIELDS.map((f) => [`${prefix}${f}`, { type: f === 'path-style' ? 'boolean' : 'string' }]));
}

const parseBool = (v) => (v == null || v === '' ? undefined : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

export class ConnectionError extends Error {}

// Build a connection from flags (prefix) and env (envPrefix). awsEnv: also read AWS_* variables.
export function connectionFromFlagsAndEnv(o, { prefix = '', envPrefix = 'S3_', awsEnv = true, folder = false } = {}) {
  const env = process.env;
  const f = (name) => o[`${prefix}${name}`];
  const e = (name) => env[`${envPrefix}${name}`];
  const aws = (name) => (awsEnv ? env[name] : undefined);

  const endpoint = f('endpoint') ?? e('ENDPOINT') ?? aws('AWS_ENDPOINT_URL_S3') ?? aws('AWS_ENDPOINT_URL');
  const provider = f('provider') ?? e('PROVIDER') ?? detectProvider(endpoint);
  const p = providerById(provider);
  if (!p) throw new ConnectionError(`Unknown --${prefix}provider "${provider}". Use one of: ${PROVIDERS.map((x) => x.id).join(', ')}`);
  let bucket = f('bucket') ?? e('BUCKET');
  let bucketPrefix = f('prefix') ?? e('PREFIX');
  if (bucket?.includes('/')) {
    // bucket/folder/sub -> bucket + prefix
    const [b, ...rest] = bucket.replace(/^s3:\/\//, '').split('/');
    bucket = b;
    bucketPrefix ??= rest.join('/');
  }
  return {
    provider,
    endpoint,
    region: f('region') ?? e('REGION') ?? regionFromEndpoint(endpoint) ?? aws('AWS_REGION') ?? p.region,
    pathStyle: f('path-style') || (parseBool(e('FORCE_PATH_STYLE')) ?? p.pathStyle),
    accessKeyId: f('access-key') ?? e('ACCESS_KEY_ID') ?? aws('AWS_ACCESS_KEY_ID'),
    secretAccessKey: f('secret-key') ?? e('SECRET_ACCESS_KEY') ?? aws('AWS_SECRET_ACCESS_KEY'),
    bucket,
    // Flags keep a raw prefix (e.g. "db/2026-12" matches a date) unless the tool wants folders.
    prefix: folder ? folderPrefix(bucketPrefix) : bucketPrefix || undefined,
  };
}

// True when nothing needs to be asked.
export const isComplete = (cfg) => !!(cfg.bucket && (cfg.accessKeyId || cfg.provider === 'aws'));

// "backups" should not also match "backups-old/": a plain name is treated as a folder.
export function folderPrefix(prefix) {
  const p = (prefix ?? '').replace(/^\/+/, '');
  if (!p) return undefined;
  return p.endsWith('/') || /\.[a-z0-9]+$/i.test(p) ? p : `${p}/`;
}

const validUrl = (v) => {
  try {
    new URL(normalizeEndpoint(v));
  } catch {
    return 'That does not look like a URL, e.g. https://s3.example.com or http://localhost:9000';
  }
};

// Interactive wizard; d holds the defaults (from flags/env or a previous answer).
// label: shown in the section titles ("Source", "Target"); write: the bucket is written to,
// so offer to create a new one and phrase the folder question accordingly.
export async function askConnection(d, { label, write = false } = {}) {
  const t = (s) => (label ? `${label}: ${s}` : s);
  section(t('Connection'), 'Enter accepts the value in brackets');
  const defIdx = Math.max(0, PROVIDERS.findIndex((p) => p.id === d.provider));
  const labels = PROVIDERS.map((p) => `${p.name}${p.note ? c.dim(`  (${p.note})`) : ''}`);
  const p = PROVIDERS[await choose(label ? `Where is the ${label.toLowerCase()} bucket?` : 'Where is the bucket?', labels, defIdx + 1)];
  const same = p.id === d.provider;
  const cfg = { provider: p.id, pathStyle: same ? d.pathStyle : p.pathStyle };

  if (p.accountId) {
    const account = await ask('Cloudflare account ID', {
      def: same ? accountFromEndpoint(d.endpoint) : undefined,
      validate: (v) => (/^[a-f0-9]{32}$/i.test(v) ? undefined : 'The account ID is 32 hex characters (R2 > Overview).'),
    });
    cfg.endpoint = p.endpointFor(null, account.toLowerCase());
    cfg.region = p.region;
  } else if (p.endpointFor) {
    cfg.region = await ask(`Region ${c.dim(`(${p.regionHint})`)}`, { def: same ? d.region : p.region });
    cfg.endpoint = p.endpointFor(cfg.region);
    console.log(`  ${c.dim('endpoint')} ${cfg.endpoint}`);
  } else if (p.id === 'aws') {
    cfg.region = await ask(`Region ${c.dim(`(${p.regionHint})`)}`, { def: same ? d.region : p.region });
    cfg.endpoint = undefined;
  } else {
    cfg.endpoint = normalizeEndpoint(
      await ask(`Endpoint URL ${c.dim(`(e.g. ${p.example})`)}`, { def: same ? d.endpoint : undefined, validate: validUrl }),
    );
    cfg.region = await ask('Region', { def: same ? d.region : p.region });
    if (p.id === 'other') cfg.pathStyle = await confirm('Use path-style URLs? (most self-hosted servers need it)', cfg.pathStyle ?? true);
  }

  section(t('Credentials'));
  const isAws = p.id === 'aws';
  cfg.accessKeyId = await ask(`Access key ID${isAws ? c.dim(' (empty = use your AWS profile)') : ''}`, {
    def: d.accessKeyId,
    required: !isAws,
  });
  cfg.secretAccessKey = cfg.accessKeyId
    ? await askHidden('Secret access key', { def: d.accessKeyId === cfg.accessKeyId ? d.secretAccessKey : undefined, defLabel: 'keep saved one' })
    : undefined;

  section(t('Bucket'));
  cfg.bucket = await pickBucket(cfg, d.bucket, { write });
  const folderQ = write ? 'Folder to put the files in' : 'Folder inside the bucket';
  cfg.prefix = folderPrefix(await ask(`${folderQ} ${c.dim('(empty = bucket root)')}`, { def: d.prefix, required: false }));
  return cfg;
}

// Offer the account's buckets when the key may list them; otherwise ask for the name.
async function pickBucket(cfg, def, { write }) {
  const spin = spinner('Looking up buckets...');
  let buckets = [];
  try {
    buckets = await listBuckets(makeClient(cfg));
    spin.stop();
  } catch {
    spin.stop(); // scoped keys often cannot list buckets: just ask for the name
  }
  if (buckets.length) {
    const extra = [c.dim('Another bucket (type its name)'), ...(write ? [c.dim('Create a new bucket')] : [])];
    const defIdx = Math.max(0, buckets.indexOf(def)) + 1;
    const i = await choose('Bucket', [...buckets, ...extra], defIdx);
    if (i < buckets.length) return buckets[i];
    if (i === buckets.length + 1) return createInteractive(cfg, def, buckets);
  }
  return ask('Bucket name', { def });
}

async function createInteractive(cfg, def, existing) {
  for (;;) {
    const name = await ask('New bucket name', {
      def: existing.includes(def) ? undefined : def,
      validate: (v) =>
        /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v) ? undefined : 'Use 3-63 lowercase letters, digits, dots or dashes.',
    });
    const spin = spinner(`Creating bucket ${name}...`);
    try {
      await createBucket(makeClient(cfg), name);
      spin.stop();
      log.ok(`Created bucket ${c.bold(name)}`);
      return name;
    } catch (err) {
      spin.stop();
      const { message, hint } = explainError(err, cfg);
      log.error(`Could not create ${name}: ${message}`);
      if (hint) log.detail(hint);
    }
  }
}
