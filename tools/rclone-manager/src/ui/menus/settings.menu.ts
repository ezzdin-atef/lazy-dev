import type { AppContext } from '../../app/context.js';
import { allPresets } from '../../config/presets.js';
import { installRclone } from '../../services/installer.service.js';
import { RcloneService } from '../../services/rclone.service.js';
import { statLocal } from '../../services/filesystem.service.js';
import { formatBytes } from '../../utils/format.js';
import { logger } from '../../utils/logger.js';
import { cleanLocalPath } from '../../utils/paths.js';
import { withSpinner } from '../components/spinner.js';
import { keyValueTable } from '../components/table.js';
import { applyColorMode, c, icon, out } from '../components/theme.js';
import { ask, askNumber, askYesNo, choose } from '../prompts/common.js';
import { pickRemote } from '../prompts/remote-picker.js';

export function settingsSummary(ctx: AppContext): string {
  const s = ctx.settings.get();
  return keyValueTable([
    ['rclone', `${ctx.rclone.binary} ${c.dim(ctx.features.version.raw)}`],
    ['rclone config', s.rcloneConfigPath ?? c.dim('rclone default')],
    ['Default preset', s.defaultPreset],
    ['Default remote', s.defaultRemote ?? c.dim('none')],
    ['Default local folder', s.defaultLocalDir ?? c.dim('current folder')],
    ['Recent paths kept', String(s.maxRecent)],
    ['History retention', `${s.history.maxEntries} entries / ${s.history.maxDays} days`],
    ['Log level', `${s.logLevel} ${c.dim(logger.path ?? '')}`],
    ['Colors', s.colors],
    ['Review before transfers', s.confirmBeforeTransfer ? 'always' : 'skip for saved profiles'],
    ['Settings file', c.dim(ctx.settings.file)],
  ]);
}

export async function settingsMenu(ctx: AppContext): Promise<void> {
  for (;;) {
    out.heading(`${icon.settings}Settings`);
    out.line(settingsSummary(ctx));
    out.line(c.dim('Credentials are never stored here: they stay in the rclone config.'));
    const s = ctx.settings.get();
    const key = await choose<string>('Change a setting', [
      { name: 'rclone executable path', value: 'rclone' },
      { name: 'Install / update rclone (official build, verified)', value: 'install' },
      { name: 'rclone config file path', value: 'config' },
      { name: 'Default transfer preset', value: 'preset' },
      { name: 'Default remote', value: 'remote' },
      { name: 'Default local folder', value: 'local' },
      { name: 'Number of recent paths', value: 'recent' },
      { name: 'Clear recent paths', value: 'clearRecent' },
      { name: 'History retention', value: 'history' },
      { name: 'Log level', value: 'log' },
      { name: 'Terminal colors', value: 'colors' },
      { name: 'Review screen before transfers', value: 'confirm' },
      { name: c.dim(`${icon.back} Back`), value: 'back' },
    ]);
    switch (key) {
      case 'back':
        return;
      case 'rclone': {
        const p = await ask('Path to rclone (empty = auto-detect):', { default: s.rclonePath ?? '' });
        if (!p) {
          ctx.settings.update((x) => ({ ...x, rclonePath: undefined }));
          out.info('Will auto-detect rclone next start.');
          break;
        }
        const full = cleanLocalPath(p);
        try {
          const v = await new RcloneService(full).version();
          ctx.settings.update((x) => ({ ...x, rclonePath: full }));
          out.success(`Saved. rclone ${v.raw} will be used from the next start.`);
        } catch {
          out.fail('That file is not a working rclone executable.');
        }
        break;
      }
      case 'install': {
        out.info(`Installs into ${ctx.paths.bin} (your user folder, no admin rights needed).`);
        if (!(await askYesNo('Download the latest official rclone release now?', true))) break;
        let last = 0;
        const res = await withSpinner('Installing rclone', () =>
          installRclone(ctx.paths.bin, {
            onStatus: (m) => out.info(m),
            onProgress: (done, total) => {
              if (done - last > 5 * 1024 * 1024 || done === total) {
                last = done;
                out.line(c.dim(`  ${formatBytes(done)} / ${formatBytes(total)}`));
              }
            },
          }),
        );
        ctx.settings.update((x) => ({ ...x, rclonePath: res.path }));
        out.success(`Installed rclone ${res.version}. It will be used from the next start.`);
        break;
      }
      case 'config': {
        const current = (await ctx.rclone.configFile()) ?? '';
        const p = await ask('rclone config file (empty = rclone default):', { default: s.rcloneConfigPath ?? current });
        const full = p ? cleanLocalPath(p) : undefined;
        if (full && !statLocal(full))
          out.warn('That file does not exist yet; rclone will create it when you add a remote.');
        ctx.settings.update((x) => ({ ...x, rcloneConfigPath: full && full !== current ? full : undefined }));
        out.success('Saved. Restart rclone-manager to use it.');
        break;
      }
      case 'preset': {
        const presets = allPresets(s.customPresets);
        const name = await choose(
          'Default preset',
          presets.map((p) => ({ name: p.name, value: p.name })),
          { default: s.defaultPreset },
        );
        const p = presets.find((x) => x.name === name)!;
        ctx.settings.update((x) => ({
          ...x,
          defaultPreset: name,
          transferDefaults: { ...x.transferDefaults, preset: name, streams: p.streams, transfers: p.transfers },
        }));
        break;
      }
      case 'remote': {
        const name = await pickRemote(ctx, { allowCreate: false, message: 'Default remote' });
        ctx.settings.update((x) => ({ ...x, defaultRemote: name }));
        break;
      }
      case 'local': {
        const p = await ask('Default local folder (empty = current folder):', { default: s.defaultLocalDir ?? '' });
        ctx.settings.update((x) => ({ ...x, defaultLocalDir: p ? cleanLocalPath(p) : undefined }));
        break;
      }
      case 'recent': {
        const n = await askNumber('How many recent paths to keep (1-50):', { default: s.maxRecent, min: 1, max: 50 });
        ctx.settings.update((x) => ({ ...x, maxRecent: n }));
        break;
      }
      case 'clearRecent':
        ctx.settings.update((x) => ({ ...x, recent: { sources: [], localDestinations: [], remotePaths: [] } }));
        out.success('Recent paths cleared.');
        break;
      case 'history': {
        const maxEntries = await askNumber('Keep at most this many entries (10-10000):', {
          default: s.history.maxEntries,
          min: 10,
          max: 10000,
        });
        const maxDays = await askNumber('Delete entries older than (days, 1-3650):', {
          default: s.history.maxDays,
          min: 1,
          max: 3650,
        });
        ctx.settings.update((x) => ({ ...x, history: { maxEntries, maxDays } }));
        break;
      }
      case 'log': {
        const level = await choose(
          'Log level (written to the log file only)',
          [
            { name: 'error', value: 'error' as const },
            { name: 'warn', value: 'warn' as const },
            { name: 'info', value: 'info' as const },
            { name: 'debug (also shows rclone commands on the review screen)', value: 'debug' as const },
          ],
          { default: s.logLevel },
        );
        ctx.settings.update((x) => ({ ...x, logLevel: level }));
        logger.configure(ctx.paths.logs, level);
        break;
      }
      case 'colors': {
        const mode = await choose(
          'Terminal colors',
          [
            { name: 'Auto', value: 'auto' as const },
            { name: 'Always', value: 'always' as const },
            { name: 'Never', value: 'never' as const },
          ],
          { default: s.colors },
        );
        ctx.settings.update((x) => ({ ...x, colors: mode }));
        applyColorMode(mode);
        break;
      }
      case 'confirm': {
        const v = await askYesNo(
          'Always show the review screen before a transfer (recommended)?',
          s.confirmBeforeTransfer,
        );
        ctx.settings.update((x) => ({ ...x, confirmBeforeTransfer: v }));
        if (!v) out.info('Saved profiles will start right away. Destructive actions (delete) always ask.');
        break;
      }
    }
  }
}
