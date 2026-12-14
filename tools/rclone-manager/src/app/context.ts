import { resolveAppPaths, type AppPaths } from '../config/paths.js';
import { HistoryService } from '../services/history.service.js';
import { installRclone } from '../services/installer.service.js';
import { ProfileService } from '../services/profile.service.js';
import { findRcloneCandidates, RcloneService, type RcloneFeatures } from '../services/rclone.service.js';
import { RemoteFsService } from '../services/remote-fs.service.js';
import { RemoteService } from '../services/remote.service.js';
import { SettingsService } from '../services/settings.service.js';
import { AppError } from '../utils/errors.js';
import { formatBytes } from '../utils/format.js';
import { logger } from '../utils/logger.js';
import { cleanLocalPath } from '../utils/paths.js';
import { c, out } from '../ui/components/theme.js';
import { withSpinner } from '../ui/components/spinner.js';
import { applyColorMode } from '../ui/components/theme.js';
import { ask, askSecret, choose, isInteractive } from '../ui/prompts/common.js';

export interface BaseContext {
  paths: AppPaths;
  settings: SettingsService;
  history: HistoryService;
  profiles: ProfileService;
}

export interface AppContext extends BaseContext {
  rclone: RcloneService;
  features: RcloneFeatures;
  remotes: RemoteService;
  rfs: RemoteFsService;
}

export function createBaseContext(): BaseContext {
  const paths = resolveAppPaths();
  const settings = new SettingsService(paths.config);
  const s = settings.get();
  logger.configure(paths.logs, s.logLevel);
  applyColorMode(s.colors);
  const history = new HistoryService(paths.data, () => settings.get().history);
  const profiles = new ProfileService(paths.config);
  return { paths, settings, history, profiles };
}

async function tryBinary(
  path: string,
  configPath: string | undefined,
): Promise<{ rclone: RcloneService; features: RcloneFeatures } | null> {
  const rclone = new RcloneService(path, { configPath });
  try {
    const features = await rclone.features();
    return { rclone, features };
  } catch (err) {
    logger.warn(`rclone candidate ${path} unusable`, err);
    return null;
  }
}

/** Find a working rclone (settings > env > PATH > managed install > common places), offering to install one. */
export async function locateRclone(base: BaseContext): Promise<{ rclone: RcloneService; features: RcloneFeatures }> {
  const settings = base.settings.get();
  const candidates = findRcloneCandidates({ settingsPath: settings.rclonePath, managedBin: base.paths.bin });
  for (const cand of candidates) {
    const found = await tryBinary(cand.path, settings.rcloneConfigPath);
    if (found) {
      logger.info(`using rclone ${found.features.version.raw} at ${cand.path} (${cand.source})`);
      return found;
    }
  }
  if (settings.rclonePath) out.warn(`The rclone path in settings does not work: ${settings.rclonePath}`);

  if (!isInteractive()) {
    throw new AppError('RCLONE_NOT_FOUND', 'rclone was not found', {
      hint: 'Install it from https://rclone.org/downloads/, put it on PATH, or set RCLONE_MANAGER_RCLONE to its full path.',
    });
  }

  out.warn('rclone was not found on this computer.');
  for (;;) {
    const action = await choose('What would you like to do?', [
      {
        name: 'Download the official rclone build (verified with SHA256, no admin rights needed)',
        value: 'install' as const,
      },
      { name: 'Enter the path to an existing rclone executable', value: 'path' as const },
      { name: 'Exit', value: 'exit' as const },
    ]);
    if (action === 'exit') throw new AppError('RCLONE_NOT_FOUND', 'rclone is required');
    if (action === 'path') {
      const p = cleanLocalPath(await ask('Path to rclone executable:', { required: true }));
      const found = await tryBinary(p, settings.rcloneConfigPath);
      if (found) {
        base.settings.update((s) => ({ ...s, rclonePath: p }));
        out.success(`Using rclone ${found.features.version.raw}`);
        return found;
      }
      out.fail('That file is not a working rclone executable.');
      continue;
    }
    try {
      let last = 0;
      const installed = await withSpinner('Installing rclone', () =>
        installRclone(base.paths.bin, {
          onStatus: (m) => out.info(m),
          onProgress: (done, total) => {
            if (done - last > 5 * 1024 * 1024 || done === total) {
              last = done;
              process.stdout.write(c.dim(`  ${formatBytes(done)} / ${formatBytes(total)}\n`));
            }
          },
        }),
      );
      base.settings.update((s) => ({ ...s, rclonePath: installed.path }));
      out.success(`Installed rclone ${installed.version} to ${installed.path}`);
      const found = await tryBinary(installed.path, settings.rcloneConfigPath);
      if (found) return found;
    } catch (err) {
      out.fail(err instanceof Error ? err.message : String(err));
    }
  }
}

/** Build the full context: locate rclone and unlock an encrypted rclone config if needed. */
export async function createContext(base: BaseContext = createBaseContext()): Promise<AppContext> {
  const { rclone, features } = await locateRclone(base);
  const remotes = new RemoteService(rclone);
  const ctx: AppContext = { ...base, rclone, features, remotes, rfs: new RemoteFsService(rclone) };
  await unlockConfig(ctx);
  return ctx;
}

async function unlockConfig(ctx: AppContext): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await ctx.remotes.dump();
      return;
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'CONFIG_ENCRYPTED') throw err;
      if (!isInteractive() || attempt >= 3) throw err;
      if (attempt === 0) {
        out.info('Your rclone configuration is encrypted. The password is kept in memory for this session only.');
      } else {
        out.fail('That password did not unlock the configuration.');
      }
      ctx.rclone.setConfigPassword(await askSecret('rclone config password:', { required: true }));
    }
  }
}
