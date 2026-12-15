import chalk from 'chalk';

export const c = {
  title: (s: string) => chalk.bold.cyan(s),
  accent: (s: string) => chalk.cyan(s),
  ok: (s: string) => chalk.green(s),
  warn: (s: string) => chalk.yellow(s),
  err: (s: string) => chalk.red(s),
  dim: (s: string) => chalk.dim(s),
  bold: (s: string) => chalk.bold(s),
  dir: (s: string) => chalk.blue.bold(s),
  file: (s: string) => s,
  path: (s: string) => chalk.magenta(s),
};

export const icon = {
  upload: '📤',
  download: '📥',
  browse: '📂',
  server: '🖥️ ',
  preset: '⚡',
  profile: '🚀',
  history: '📊',
  test: '🔍',
  settings: '⚙️ ',
  exit: '🚪',
  folder: '📁',
  file: '📄',
  drive: '💽',
  up: '⬆️ ',
  check: '✔',
  cross: '✖',
  warn: '⚠',
  info: 'ℹ',
  back: '↩',
  plus: '➕',
  keyboard: '⌨️ ',
  recent: '🕘',
  home: '🏠',
  eye: '👁️ ',
  trash: '🗑️ ',
  pencil: '✏️ ',
  refresh: '🔄',
  clipboard: '📋',
  details: '🔎',
};

export function applyColorMode(mode: 'auto' | 'always' | 'never'): void {
  if (mode === 'never' || process.env.NO_COLOR) chalk.level = 0;
  else if (mode === 'always' && chalk.level === 0) chalk.level = 1;
}

const write = (s: string): void => {
  process.stdout.write(s);
};

export const out = {
  line: (s = ''): void => write(`${s}\n`),
  success: (s: string): void => write(`${c.ok(icon.check)} ${s}\n`),
  info: (s: string): void => write(`${c.accent(icon.info)} ${s}\n`),
  warn: (s: string): void => write(`${c.warn(icon.warn)} ${c.warn(s)}\n`),
  fail: (s: string): void => write(`${c.err(icon.cross)} ${s}\n`),
  heading: (s: string): void => write(`\n${c.title(s)}\n`),
};
