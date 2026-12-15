import type { ConnectionSide } from '#shared/s3/connection.ts';

/** This tool has one connection: --bucket / S3_BUCKET. */
export const SIDE: ConnectionSide = {
  label: '',
  flagPrefix: '',
  envPrefix: 'S3_',
  readAwsEnv: true,
  // "db/2026-12" may also be the start of a file name.
  prefixIsFolder: false,
  writable: false,
};
