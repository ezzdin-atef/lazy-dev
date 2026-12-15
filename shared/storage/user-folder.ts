import os from 'node:os';
import path from 'node:path';

/**
 * Where a tool keeps its files: ~/.my-scripts/<name>. MY_SCRIPTS_HOME replaces ~/.my-scripts
 * (tests, portable use).
 */
export function userFolder(name: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return path.join(env.MY_SCRIPTS_HOME ? path.resolve(env.MY_SCRIPTS_HOME) : path.join(home, '.my-scripts'), name);
}
