import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { userFolder } from '#shared/storage/user-folder.ts';

export const APP_NAME = 'rclone-manager';

export interface AppPaths {
  /** Settings, profiles. */
  config: string;
  /** History, downloaded rclone binary. */
  data: string;
  logs: string;
  bin: string;
}

/** Everything lives in ~/.my-scripts/rclone-manager. RCLONE_MANAGER_HOME points it elsewhere (tests, portable use). */
export function resolveAppPaths(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): AppPaths {
  const root = env.RCLONE_MANAGER_HOME ? path.resolve(env.RCLONE_MANAGER_HOME) : userFolder(APP_NAME, env, home);
  return { config: root, data: root, logs: path.join(root, 'logs'), bin: path.join(root, 'bin') };
}

/** The per-OS folders used before ~/.my-scripts. */
export function legacyFolders(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  home = os.homedir(),
): string[] {
  const roots =
    platform === 'win32'
      ? [env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')]
      : platform === 'darwin'
        ? [path.join(home, 'Library', 'Preferences'), path.join(home, 'Library', 'Application Support')]
        : [env.XDG_CONFIG_HOME ?? path.join(home, '.config'), env.XDG_DATA_HOME ?? path.join(home, '.local', 'share')];
  return roots.map((r) => path.join(r, APP_NAME));
}

/**
 * First run with the new folder: bring settings, profiles and history along. They are copied, so the old
 * files stay as a backup. Returns the names of the copied files.
 */
export function adoptLegacyFiles(root: string, folders: string[]): string[] {
  if (fs.existsSync(root)) return [];
  const copied: string[] = [];
  for (const folder of folders) {
    for (const name of ['settings.json', 'profiles.json', 'history.json']) {
      const from = path.join(folder, name);
      if (!fs.existsSync(from)) continue;
      fs.mkdirSync(root, { recursive: true });
      fs.copyFileSync(from, path.join(root, name));
      copied.push(name);
    }
  }
  return copied;
}
