import { Transform, type Readable } from 'node:stream';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type PutObjectCommandInput,
  type S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import type { S3File } from '#shared/s3/client.ts';
import type { S3Connection } from '#shared/s3/connection.ts';
import { SizeMismatchError } from '#shared/s3/errors.ts';
import { normalizeEndpoint } from '#shared/s3/providers.ts';

const MB = 1024 * 1024;
/** Larger objects cannot be copied with a single CopyObject call. */
const MAX_SERVER_SIDE_COPY = 5 * 1024 * MB;

/** S3 allows 10,000 parts and R2 wants equal parts: 8 MB covers files up to ~70 GB, bigger ones get bigger parts. */
export const partSizeFor = (size: number): number => Math.max(8 * MB, Math.ceil(size / 9000 / MB) * MB);

/** The server can copy by itself only when one key reads the source and writes the target. */
export const isSameServer = (a: S3Connection, b: S3Connection): boolean =>
  normalizeEndpoint(a.endpoint) === normalizeEndpoint(b.endpoint) &&
  (Boolean(a.endpoint) || a.region === b.region) &&
  a.accessKeyId === b.accessKeyId &&
  a.secretAccessKey === b.secretAccessKey;

export interface ObjectCopy extends S3File {
  targetKey: string;
}

interface Place {
  client: S3Client;
  bucket: string;
}

interface CopyIo {
  signal: AbortSignal;
  onBytes: (bytes: number) => void;
}

/** Copy one object and check its size on the target. */
export async function copyObject(
  source: Place,
  target: Place,
  file: ObjectCopy,
  io: CopyIo & { serverSide: boolean },
): Promise<void> {
  if (io.serverSide && file.size < MAX_SERVER_SIDE_COPY) await copyOnServer(source, target, file, io);
  else await streamThrough(source, target, file, io);

  const head = await target.client.send(new HeadObjectCommand({ Bucket: target.bucket, Key: file.targetKey }), {
    abortSignal: io.signal,
  });
  const size = Number(head.ContentLength ?? -1);
  if (size !== file.size) throw new SizeMismatchError(file.size, size);
}

async function copyOnServer(source: Place, target: Place, file: ObjectCopy, io: CopyIo): Promise<void> {
  await target.client.send(
    new CopyObjectCommand({
      Bucket: target.bucket,
      Key: file.targetKey,
      CopySource: `${source.bucket}/${file.key.split('/').map(encodeURIComponent).join('/')}`,
      MetadataDirective: 'COPY',
    }),
    { abortSignal: io.signal },
  );
  io.onBytes(file.size);
}

/** Download and upload at the same time; nothing touches the disk. */
async function streamThrough(source: Place, target: Place, file: ObjectCopy, io: CopyIo): Promise<void> {
  const res = await source.client.send(new GetObjectCommand({ Bucket: source.bucket, Key: file.key }), {
    abortSignal: io.signal,
  });
  const body = res.Body as Readable;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      io.onBytes(chunk.length);
      done(null, chunk);
    },
  });
  body.on('error', (err) => counter.destroy(err));
  body.pipe(counter);

  // ACLs are left out: R2 and many others reject them.
  const params: PutObjectCommandInput = {
    Bucket: target.bucket,
    Key: file.targetKey,
    Body: counter,
    ContentType: res.ContentType,
    CacheControl: res.CacheControl,
    ContentDisposition: res.ContentDisposition,
    ContentEncoding: res.ContentEncoding,
    ContentLanguage: res.ContentLanguage,
    ...(Object.keys(res.Metadata ?? {}).length ? { Metadata: res.Metadata } : {}),
  };
  const upload = new Upload({
    client: target.client,
    params,
    partSize: partSizeFor(file.size),
    queueSize: 4,
    leavePartsOnError: false,
  });
  const onAbort = (): void => {
    body.destroy();
    upload.abort().catch(() => undefined);
  };
  io.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await upload.done();
  } finally {
    io.signal.removeEventListener('abort', onAbort);
  }
}

/** An empty "folder" object. */
export async function createFolder(client: S3Client, bucket: string, key: string): Promise<void> {
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: Buffer.alloc(0), ContentLength: 0 }));
}

export async function deleteObject(client: S3Client, bucket: string, key: string): Promise<void> {
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}
