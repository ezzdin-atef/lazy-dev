import { ask, askSecret, askYesNo, choose, Separator, type Choice } from '#shared/ui/prompts.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { createBucket, createS3Client, listBuckets } from './client.ts';
import { toFolderPrefix, type ConnectionSide, type S3Connection, type S3ConnectionDraft } from './connection.ts';
import { explainS3Error } from './errors.ts';
import { PROVIDERS, accountFromEndpoint, normalizeEndpoint, providerById, type Provider } from './providers.ts';

const inSentence = (side: ConnectionSide): string => (side.label ? `${side.label.toLowerCase()} ` : '');

/** Ask for every part of a connection. `current` fills in the answers, from the environment or an earlier try. */
export async function askConnection(current: S3ConnectionDraft, side: ConnectionSide): Promise<S3Connection> {
  out.heading(side.label ? `Connect the ${inSentence(side).trim()}` : 'Connect');
  const providerId = await choose(
    `Where is the ${inSentence(side)}bucket?`,
    PROVIDERS.map((p) => ({ name: `${p.name}${p.note ? c.dim(`  (${p.note})`) : ''}`, value: p.id })),
    { default: current.provider },
  );
  const provider = providerById(providerId)!;
  // Answers for another provider are no use as defaults.
  const known = providerId === current.provider ? current : undefined;
  const server = await askServer(provider, known);
  const keys = await askKeys(provider, current);
  const account = { provider: provider.id, ...server, ...keys };
  return { ...account, ...(await askBucketAndFolder(account, side, current)) };
}

/** Keep the server and keys, choose another bucket. */
export async function askBucketAndFolder(
  account: Omit<S3ConnectionDraft, 'bucket' | 'prefix'>,
  side: ConnectionSide,
  current: { bucket?: string | undefined; prefix?: string | undefined } = {},
): Promise<{ bucket: string; prefix?: string }> {
  const bucket = await askBucket(account, side, current.bucket);
  const prefix = toFolderPrefix(
    await ask(`${side.writable ? 'Folder to put the files in' : 'Folder inside the bucket'} (empty = everything):`, {
      ...(current.prefix ? { default: current.prefix } : {}),
    }),
  );
  return prefix ? { bucket, prefix } : { bucket };
}

async function askServer(
  provider: Provider,
  known: S3ConnectionDraft | undefined,
): Promise<Pick<S3Connection, 'endpoint' | 'region' | 'pathStyle'>> {
  const pathStyle = known?.pathStyle ?? provider.pathStyle;
  if (provider.needsAccountId) {
    const account = await ask('Cloudflare account ID:', {
      required: true,
      default: accountFromEndpoint(known?.endpoint) ?? '',
      validate: (v) =>
        /^[a-f0-9]{32}$/i.test(v.trim()) || 'The account ID is 32 letters and digits (Cloudflare > R2 > Overview).',
    });
    return { endpoint: provider.endpointFor!(account.toLowerCase()), region: provider.region, pathStyle };
  }
  const askRegion = () =>
    ask(`Region${provider.regionHint ? ` (${provider.regionHint})` : ''}:`, {
      required: true,
      default: known?.region ?? provider.region,
    });
  if (provider.endpointFor) {
    const region = await askRegion();
    return { endpoint: provider.endpointFor(region), region, pathStyle };
  }
  if (provider.id === 'aws') return { region: await askRegion(), pathStyle };

  const endpoint = normalizeEndpoint(
    await ask(`Server address (e.g. ${provider.example}):`, {
      required: true,
      default: known?.endpoint ?? '',
      validate: (v) => URL.canParse(normalizeEndpoint(v) ?? '') || `That is not an address, e.g. ${provider.example}`,
    }),
  );
  const region = await askRegion();
  if (provider.id !== 'other') return { ...(endpoint ? { endpoint } : {}), region, pathStyle };
  return {
    ...(endpoint ? { endpoint } : {}),
    region,
    pathStyle: await askYesNo('Use path-style URLs? (most self-hosted servers need it)', pathStyle),
  };
}

async function askKeys(
  provider: Provider,
  current: S3ConnectionDraft,
): Promise<Pick<S3Connection, 'accessKeyId' | 'secretAccessKey'>> {
  const optional = provider.id === 'aws';
  const accessKeyId = await ask(`Access key ID${optional ? ' (empty = use your AWS profile)' : ''}:`, {
    required: !optional,
    ...(current.accessKeyId ? { default: current.accessKeyId } : {}),
  });
  if (!accessKeyId) return {};
  const secretAccessKey = await askSecret('Secret access key:', {
    required: true,
    current: accessKeyId === current.accessKeyId ? current.secretAccessKey : undefined,
  });
  return { accessKeyId, secretAccessKey };
}

/** Pick from the account's buckets when the key may list them, otherwise type the name. */
async function askBucket(
  account: Omit<S3ConnectionDraft, 'bucket' | 'prefix'>,
  side: ConnectionSide,
  current: string | undefined,
): Promise<string> {
  // Keys limited to one bucket often cannot list them. That is fine.
  const buckets = await withSpinner('Looking up buckets', () =>
    listBuckets(createS3Client(account)).catch((): string[] => []),
  );
  const typeName = () => ask('Bucket name:', { required: true, ...(current ? { default: current } : {}) });
  if (!buckets.length && !side.writable) return typeName();

  type Pick = { bucket: string } | 'type' | 'create';
  const options = buckets.map((bucket): Choice<Pick> => ({ name: bucket, value: { bucket } }));
  const picked = await choose<Pick>(
    'Which bucket?',
    [
      ...options,
      ...(options.length ? [new Separator()] : []),
      {
        name: `${icon.keyboard}${options.length ? 'Another bucket (type its name)' : 'Type the bucket name'}`,
        value: 'type',
      },
      ...(side.writable ? [{ name: `${icon.plus} Create a new bucket`, value: 'create' as const }] : []),
    ],
    {
      default:
        options.find((o) => (o.value as { bucket: string }).bucket === current)?.value ?? options[0]?.value ?? 'type',
    },
  );
  if (picked === 'type') return typeName();
  if (picked === 'create') return createNewBucket(account);
  return picked.bucket;
}

async function createNewBucket(account: Omit<S3ConnectionDraft, 'bucket' | 'prefix'>): Promise<string> {
  for (;;) {
    const name = await ask('New bucket name:', {
      required: true,
      validate: (v) =>
        /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v.trim()) || 'Use 3-63 lowercase letters, digits, dots or dashes.',
    });
    try {
      await withSpinner(`Creating bucket ${name}`, () => createBucket(createS3Client(account), name));
      out.success(`Created bucket ${c.bold(name)}`);
      return name;
    } catch (err) {
      const { message, hint } = explainS3Error(err, account);
      out.fail(`Could not create ${name}: ${message}`);
      if (hint) out.info(hint);
    }
  }
}
