import { CreateBucketCommand, ListBucketsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import type { S3ConnectionDraft } from './connection.ts';
import { hostOf, normalizeEndpoint } from './providers.ts';

export interface S3File {
  key: string;
  size: number;
  modified: Date | null;
}

export interface S3Listing {
  files: S3File[];
  /** Empty "folder" objects: zero bytes, key ends in "/". */
  folders: S3File[];
}

export function createS3Client(conn: Omit<S3ConnectionDraft, 'provider' | 'bucket' | 'prefix'>): S3Client {
  const endpoint = normalizeEndpoint(conn.endpoint);
  // Spaces signs requests as us-east-1; its region is only part of the address.
  const region = hostOf(endpoint).endsWith('digitaloceanspaces.com') ? 'us-east-1' : conn.region || 'us-east-1';
  return new S3Client({
    region,
    forcePathStyle: conn.pathStyle,
    ...(endpoint ? { endpoint } : {}),
    ...(conn.accessKeyId
      ? { credentials: { accessKeyId: conn.accessKeyId, secretAccessKey: conn.secretAccessKey ?? '' } }
      : {}),
    // Newer SDKs add CRC checksums by default, which many S3-compatible servers reject.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 4,
  });
}

export async function listBuckets(client: S3Client): Promise<string[]> {
  const res = await client.send(new ListBucketsCommand({}));
  return (res.Buckets ?? []).flatMap((b) => b.Name ?? []).sort();
}

export async function createBucket(client: S3Client, bucket: string): Promise<void> {
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
}

/** Every object under the prefix, sorted by key. */
export async function listObjects(
  client: S3Client,
  opts: { bucket: string; prefix?: string | undefined; onProgress?: (found: number) => void },
): Promise<S3Listing> {
  const files: S3File[] = [];
  const folders: S3File[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({
        Bucket: opts.bucket,
        Prefix: opts.prefix || undefined,
        ContinuationToken: token,
        MaxKeys: 1000,
      }),
    );
    for (const object of page.Contents ?? []) {
      if (!object.Key) continue;
      const file = { key: object.Key, size: Number(object.Size ?? 0), modified: object.LastModified ?? null };
      (file.key.endsWith('/') && file.size === 0 ? folders : files).push(file);
    }
    opts.onProgress?.(files.length);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { files, folders };
}
