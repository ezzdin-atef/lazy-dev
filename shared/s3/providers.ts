// What differs between S3-compatible services: addresses, regions and URL style.

export interface Provider {
  id: string;
  name: string;
  /** Shown next to the name in the menu. */
  note?: string;
  /** Default region. */
  region: string;
  regionHint?: string;
  /** Bucket in the URL path instead of the host name. */
  pathStyle: boolean;
  /** Builds the address from the region (or the account id for R2). Without it, the user enters a URL. */
  endpointFor?: (regionOrAccount: string) => string;
  /** The address contains a Cloudflare account id. */
  needsAccountId?: boolean;
  /** Example address, for providers without `endpointFor`. */
  example?: string;
}

export const PROVIDERS: Provider[] = [
  { id: 'aws', name: 'Amazon S3', region: 'us-east-1', regionHint: 'e.g. us-east-1, eu-central-1', pathStyle: false },
  {
    id: 'do',
    name: 'DigitalOcean Spaces',
    region: 'nyc3',
    regionHint: 'nyc3, sfo3, ams3, fra1, lon1, sgp1, syd1, ...',
    endpointFor: (region) => `https://${region}.digitaloceanspaces.com`,
    pathStyle: false,
  },
  {
    id: 'minio',
    name: 'MinIO',
    note: 'self-hosted, e.g. on Coolify',
    example: 'http://localhost:9000',
    region: 'us-east-1',
    pathStyle: true,
  },
  {
    id: 'r2',
    name: 'Cloudflare R2',
    region: 'auto',
    needsAccountId: true,
    endpointFor: (account) => `https://${account}.r2.cloudflarestorage.com`,
    pathStyle: true,
  },
  {
    id: 'b2',
    name: 'Backblaze B2',
    region: 'us-west-004',
    regionHint: 'the part after "s3." in your endpoint',
    endpointFor: (region) => `https://s3.${region}.backblazeb2.com`,
    pathStyle: false,
  },
  {
    id: 'wasabi',
    name: 'Wasabi',
    region: 'us-east-1',
    regionHint: 'e.g. us-east-1, eu-central-1',
    endpointFor: (region) => `https://s3.${region}.wasabisys.com`,
    pathStyle: false,
  },
  {
    id: 'other',
    name: 'Other S3-compatible',
    note: 'Hetzner, Scaleway, Linode, OVH, Garage, Ceph, ...',
    example: 'https://s3.example.com',
    region: 'us-east-1',
    pathStyle: true,
  },
];

export const PROVIDER_IDS = PROVIDERS.map((p) => p.id);

export function providerById(id: string): Provider | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

/** Addresses that are normally plain HTTP: localhost, private networks, single-word and .local names. */
const LOCAL_ADDRESS =
  /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[^/.:]+(:\d+)?$|[^/]*\.(local|lan|internal)(:\d+)?$)/i;

/** Add the missing scheme and drop trailing slashes. An empty endpoint means Amazon S3. */
export function normalizeEndpoint(endpoint: string | undefined): string | undefined {
  if (!endpoint) return undefined;
  const address = endpoint.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(address)) return address;
  return `${LOCAL_ADDRESS.test(address) ? 'http' : 'https'}://${address}`;
}

export function hostOf(endpoint: string | undefined): string {
  return URL.parse(normalizeEndpoint(endpoint) ?? '')?.host.toLowerCase() ?? '';
}

export function detectProvider(endpoint: string | undefined): string {
  if (!endpoint) return 'aws';
  const host = hostOf(endpoint);
  if (host.endsWith('amazonaws.com')) return 'aws';
  if (host.endsWith('digitaloceanspaces.com')) return 'do';
  if (host.endsWith('r2.cloudflarestorage.com')) return 'r2';
  if (host.endsWith('backblazeb2.com')) return 'b2';
  if (host.endsWith('wasabisys.com')) return 'wasabi';
  if (/minio/i.test(host) || /^(localhost|127\.|10\.|192\.168\.)/.test(host) || host.endsWith(':9000')) return 'minio';
  return 'other';
}

/** Region inside a well-known address, e.g. fra1 from https://fra1.digitaloceanspaces.com */
export function regionFromEndpoint(endpoint: string | undefined): string | undefined {
  const host = hostOf(endpoint);
  return (
    /^([a-z0-9-]+)\.digitaloceanspaces\.com$/.exec(host)?.[1] ??
    /^s3\.([a-z0-9-]+)\.(?:backblazeb2|wasabisys)\.com$/.exec(host)?.[1] ??
    /^s3[.-]([a-z0-9-]+)\.amazonaws\.com$/.exec(host)?.[1]
  );
}

export function accountFromEndpoint(endpoint: string | undefined): string | undefined {
  return /^([a-f0-9]{32})\.r2\.cloudflarestorage\.com$/.exec(hostOf(endpoint))?.[1];
}
