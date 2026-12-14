import os from 'node:os';
import path from 'node:path';

export const APP_NAME = 'rclone-manager';

export interface AppPaths {
  /** Settings, profiles. */
  config: string;
  /** History, downloaded rclone binary. */
  data: string;
  logs: string;
  bin: string;
}

/**
 * OS-specific application directories (no admin rights needed):
 *  - Windows: %APPDATA%\rclone-manager and %LOCALAPPDATA%\rclone-manager
 *  - macOS:   ~/Library/Preferences/rclone-manager and ~/Library/Application Support/rclone-manager
 *  - Linux:   $XDG_CONFIG_HOME/rclone-manager and $XDG_DATA_HOME/rclone-manager
 * RCLONE_MANAGER_HOME overrides everything (handy for tests and portable installs).
 */
export function resolveAppPaths(env: NodeJS.ProcessEnv = process.env, platform = process.platform): AppPaths {
  const override = env.RCLONE_MANAGER_HOME;
  if (override) {
    const root = path.resolve(override);
    return { config: root, data: root, logs: path.join(root, 'logs'), bin: path.join(root, 'bin') };
  }
  const home = os.homedir();
  let config: string;
  let data: string;
  if (platform === 'win32') {
    config = path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), APP_NAME);
    data = path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), APP_NAME);
  } else if (platform === 'darwin') {
    config = path.join(home, 'Library', 'Preferences', APP_NAME);
    data = path.join(home, 'Library', 'Application Support', APP_NAME);
  } else {
    config = path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), APP_NAME);
    data = path.join(env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), APP_NAME);
  }
  return { config, data, logs: path.join(data, 'logs'), bin: path.join(data, 'bin') };
}
