export interface MigrateOptions {
  project?: string;
  source?: string;
  target?: string;
  schema?: string[];
  excludeSchema?: string[];
  schemaOnly?: boolean;
  user?: string;
  password?: string;
  database?: string;
  resetPassword?: boolean;
  locale?: string;
  clean?: boolean;
  backupDir: string;
  skipBackup?: boolean;
  skipVerify?: boolean;
  jobs: number;
  yes?: boolean;
}

/** Fill in what the command line left out from the environment. */
export function withEnvironment(options: MigrateOptions, env: NodeJS.ProcessEnv = process.env): MigrateOptions {
  const fromEnv = {
    project: env.PROJECT_NAME,
    source: env.SOURCE_DATABASE_URL,
    target: env.TARGET_DATABASE_URL,
    user: env.TARGET_DB_USER,
    password: env.TARGET_DB_PASSWORD,
    database: env.TARGET_DB_NAME,
  };
  const known = Object.entries(fromEnv).filter(([, value]) => value);
  return { ...Object.fromEntries(known), ...options };
}
