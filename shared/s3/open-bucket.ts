import type { S3Client } from '@aws-sdk/client-s3';
import { offerToSave, pickConnection } from '#shared/storage/pick-connection.ts';
import { choose, askYesNo } from '#shared/ui/prompts.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { c, icon, out } from '#shared/ui/theme.ts';
import { formatBytes, formatCount, pluralize } from '#shared/utils/format.ts';
import { createS3Client, listObjects, type S3Listing } from './client.ts';
import {
  describeConnection,
  isComplete,
  readConnection,
  requireComplete,
  s3Url,
  savedS3Connections,
  serverName,
  sideOption,
  type CliValues,
  type ConnectionSide,
  type S3Connection,
} from './connection.ts';
import { askBucketAndFolder, askConnection } from './connection-prompts.ts';
import { explainS3Error, toS3AppError } from './errors.ts';

export interface OpenBucket {
  connection: S3Connection;
  client: S3Client;
  listing: S3Listing;
}

/**
 * Connect one side and list its files. The connection comes from the flags, a saved connection, the
 * environment, or questions; one that was typed in and works can be saved for next time.
 */
export async function openBucket(
  values: CliValues,
  side: ConnectionSide,
  interactive: boolean,
  otherSide?: S3Connection,
): Promise<OpenBucket> {
  const { connection, isNew, savedAs } = await chooseConnection(values, side, interactive, otherSide);
  const { opened, changed } = await connectAndList(connection, side, interactive);
  const { files } = opened.listing;
  const size = files.reduce((sum, f) => sum + f.size, 0);
  out.success(
    `${side.label ? `${side.label}: ` : ''}${s3Url(opened.connection)}  ` +
      c.dim(`${serverName(opened.connection)} · ${pluralize(files.length, 'file')}, ${formatBytes(size)}`),
  );
  if (interactive && (isNew || changed))
    await offerToSave(savedS3Connections(), opened.connection, opened.connection.bucket, savedAs);
  return opened;
}

async function chooseConnection(
  values: CliValues,
  side: ConnectionSide,
  interactive: boolean,
  otherSide?: S3Connection,
): Promise<{ connection: S3Connection; isNew: boolean; savedAs?: string }> {
  const saved = savedS3Connections();
  const name = sideOption(values, side, 'connection');
  if (name) {
    const found = saved.require(name);
    saved.save(found.name, found.settings); // now the last used one
    return { connection: requireComplete(readConnection(values, side, found.settings), side), isNew: false };
  }

  const given = readConnection(values, side);
  if (!interactive) return { connection: requireComplete(given, side), isNew: false };
  // A bucket on the command line is a clear choice; one in the environment is only an offer.
  if (sideOption(values, side, 'bucket') && isComplete(given)) return { connection: given, isNew: false };

  const picked = await pickConnection<S3Connection, 'environment' | 'bucket'>(saved, {
    message: side.label ? `${side.label} connection:` : 'Which connection?',
    newLabel: 'Connect a new storage',
    describe: describeConnection,
    edit: (conn) => askConnection(conn, side),
    isOtherSide: (conn) =>
      otherSide !== undefined && serverName(conn) === serverName(otherSide) && s3Url(conn) === s3Url(otherSide),
    extra: [
      ...(saved.list().length
        ? [{ name: `${icon.folder} Another bucket on a saved connection`, value: 'bucket' as const }]
        : []),
      ...(isComplete(given)
        ? [
            {
              name: `${icon.settings}From the environment  ${c.dim(describeConnection(given))}`,
              value: 'environment' as const,
            },
          ]
        : []),
    ],
  });
  switch (picked.kind) {
    case 'saved':
      saved.save(picked.connection.name, picked.connection.settings);
      return { connection: picked.connection.settings, isNew: false, savedAs: picked.connection.name };
    case 'environment':
      return { connection: requireComplete(given, side), isNew: true };
    case 'bucket': {
      const account = await choose(
        'On which connection?',
        saved.list().map((item) => ({ name: item.name, value: item.settings })),
      );
      const { prefix: _folder, ...server } = account;
      return { connection: { ...server, ...(await askBucketAndFolder(server, side)) }, isNew: true };
    }
    case 'new':
      return { connection: await askConnection(given, side), isNew: true };
  }
}

/** List the files; when that fails, offer to correct the settings and try again. */
async function connectAndList(
  initial: S3Connection,
  side: ConnectionSide,
  interactive: boolean,
): Promise<{ opened: OpenBucket; changed: boolean }> {
  let connection = initial;
  for (;;) {
    const client = createS3Client(connection);
    const url = s3Url(connection);
    try {
      const listing = await withSpinner(`Listing ${url}`, (setText) =>
        listObjects(client, {
          bucket: connection.bucket,
          prefix: connection.prefix,
          onProgress: (found) => setText(`Listing ${url}  ${c.dim(`${formatCount(found)} files`)}`),
        }),
      );
      return { opened: { connection, client, listing }, changed: connection !== initial };
    } catch (err) {
      const title = `Could not list ${url}`;
      if (!interactive) throw toS3AppError(title, err, connection);
      const { message, hint } = explainS3Error(err, connection);
      out.fail(`${title}: ${message}`);
      if (hint) out.info(hint);
      if (!(await askYesNo('Change the connection settings and try again?', true)))
        throw toS3AppError(title, err, connection);
      connection = await askConnection(connection, side);
    }
  }
}
