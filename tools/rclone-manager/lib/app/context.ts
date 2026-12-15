import { adoptLegacyFiles, legacyFolders, resolveAppPaths, type AppPaths } from '../config/paths.ts';
import { HistoryService } from '../services/history.service.ts';
import { installRclone } from '../services/installer.service.ts';
import { ProfileService } from '../services/profile.service.ts';
import { findRcloneCandidates, RcloneService, type RcloneFeatures } from '../services/rclone.service.ts';
import { RemoteFsService } from '../services/remote-fs.service.ts';
import { RemoteService } from '../services/remote.service.ts';
import { SettingsService } from '../services/settings.service.ts';
import { AppError } from '#shared/errors.ts';
import { formatBytes } from '#shared/utils/format.ts';
import { logger } from '../utils/logger.ts';
import { cleanLocalPath } from '../utils/paths.ts';
import { c, out } from '#shared/ui/theme.ts';
import { withSpinner } from '#shared/ui/spinner.ts';
import { applyColorMode } from '#shared/ui/theme.ts';
import { ask, askSecret, choose, isInteractive } from '#shared/ui/prompts.ts';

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
  if (!process.env.RCLONE_MANAGER_HOME && !process.env.MY_SCRIPTS_HOME) {
    const copied = adoptLegacyFiles(paths.config, legacyFolders());
    // stderr, so --json output stays clean
    if (copied.length) process.stderr.write(`Copied ${copied.join(', ')} to ${paths.config}\n`);
  }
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
    // Antivirus can hold up a program for seconds, so show that something is happening.
    const starting = () => tryBinary(cand.path, settings.rcloneConfigPath);
    const found = isInteractive() ? await withSpinner('Starting rclone', starting) : await starting();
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
