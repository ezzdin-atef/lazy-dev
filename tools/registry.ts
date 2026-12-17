export interface Tool {
  /** Folder below tools/, command name and npm script. */
  name: string;
  title: string;
  description: string;
}

/** Every tool of this repository. tests/registry.test.ts checks that package.json and the README agree. */
export const TOOLS: Tool[] = [
  {
    name: 'rclone-manager',
    title: '🖥️  Servers and Nextcloud',
    description: 'Upload, download, browse and share files',
  },
  {
    name: 's3-download',
    title: '📥 Download from a bucket',
    description: 'Any S3-compatible storage to this computer',
  },
  { name: 's3-transfer', title: '🔁 Copy between buckets', description: 'Copy or move files, also across providers' },
  {
    name: 'pg-migrate',
    title: '🐘 PostgreSQL',
    description: 'Clone, create a database and user, download, connect',
  },
];
