import type { ConnectionSide } from '#shared/s3/connection.ts';

/** This tool has two connections: --from-bucket / FROM_S3_BUCKET and --to-bucket / TO_S3_BUCKET. */
export const SOURCE: ConnectionSide = {
  label: 'Source',
  flagPrefix: 'from-',
  envPrefix: 'FROM_S3_',
  // AWS_* could belong to either side, so neither uses it.
  readAwsEnv: false,
  prefixIsFolder: true,
  writable: false,
};

export const TARGET: ConnectionSide = {
  ...SOURCE,
  label: 'Target',
  flagPrefix: 'to-',
  envPrefix: 'TO_S3_',
  writable: true,
};
