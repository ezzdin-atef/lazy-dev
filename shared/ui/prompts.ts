import { checkbox, confirm, input, number, password, search, select, Separator } from '@inquirer/prompts';
import { AppError } from '#shared/errors.ts';

export { Separator };

export interface Choice<T> {
  name: string;
  value: T;
  description?: string;
  disabled?: boolean | string;
  /** Extra text matched by search but not shown. */
  keywords?: string;
}

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.env.CI !== 'true';
}

export function requireInteractive(what: string): void {
  if (!isInteractive()) {
    throw new AppError('NOT_INTERACTIVE', `${what} needs an interactive terminal`, {
      hint: 'Pass the required options on the command line (see --help).',
    });
  }
}

export function pageSize(reserve = 8): number {
  const rows = process.stdout.rows || 24;
  return Math.max(6, Math.min(25, rows - reserve));
}

export async function choose<T>(
  message: string,
  choices: Array<Choice<T> | Separator>,
  opts: { default?: T } = {},
): Promise<T> {
  return select<T>({
    message,
    choices: choices.map((ch) =>
      ch instanceof Separator
        ? ch
        : { name: ch.name, value: ch.value, description: ch.description, disabled: ch.disabled },
    ),
    pageSize: pageSize(),
    loop: false,
    ...(opts.default !== undefined ? { default: opts.default } : {}),
  });
}

/** Space to tick, a to tick all, Enter to accept. At least one must be ticked. */
export async function chooseMany<T>(message: string, choices: Array<Choice<T> & { checked?: boolean }>): Promise<T[]> {
  return checkbox<T>({
    message,
    choices: choices.map((ch) => ({
      name: ch.name,
      value: ch.value,
      checked: ch.checked ?? false,
      ...(ch.disabled !== undefined ? { disabled: ch.disabled } : {}),
    })),
    pageSize: pageSize(),
    loop: false,
    required: true,
  });
}

/**
 * A searchable list: type to filter, arrows to move, Enter to pick. `pinned` choices always show
 * at the top (actions like "Go up"), the rest are filtered by the search term.
 */
export async function searchChoose<T>(
  message: string,
  choices: Array<Choice<T>>,
  opts: { pinned?: Array<Choice<T>>; emptyText?: string; pinnedBottom?: Array<Choice<T>> } = {},
): Promise<T> {
  return search<T>({
    message,
    pageSize: pageSize(),
    source: (term) => {
      const t = (term ?? '').trim().toLowerCase();
      const filtered = t
        ? choices.filter((ch) => `${ch.name} ${ch.keywords ?? ''}`.toLowerCase().includes(t))
        : choices;
      const list: Array<Choice<T> | Separator> = [];
      const pinned = opts.pinned ?? [];
      list.push(...pinned);
      if (pinned.length && (filtered.length || opts.emptyText)) list.push(new Separator());
      if (filtered.length) list.push(...filtered);
      else if (opts.emptyText) list.push(new Separator(`  ${t ? 'No matches' : opts.emptyText}`));
      if (opts.pinnedBottom?.length) list.push(new Separator(), ...opts.pinnedBottom);
      return list.map((ch) =>
        ch instanceof Separator
          ? ch
          : { name: ch.name, value: ch.value, description: ch.description, disabled: ch.disabled },
      );
    },
  });
}

export async function ask(
  message: string,
  opts: { default?: string; validate?: (v: string) => true | string; required?: boolean } = {},
): Promise<string> {
  const value = await input({
    message,
    ...(opts.default !== undefined ? { default: opts.default } : {}),
    validate: (v) => {
      if (opts.required && !v.trim()) return 'This value is required';
      return opts.validate ? opts.validate(v) : true;
    },
  });
  return value.trim();
}

/** Hidden input. The value is never echoed (shown as ••••). With `current`, an empty answer keeps that value. */
export async function askSecret(
  message: string,
  opts: { required?: boolean; current?: string | undefined } = {},
): Promise<string> {
  const answer = await password({
    message: opts.current ? `${message} (Enter = keep the current one)` : message,
    mask: '•',
    validate: (v) => (opts.required && !v && !opts.current ? 'This value is required' : true),
  });
  return answer || (opts.current ?? '');
}

export async function askNumber(
  message: string,
  opts: { default?: number; min?: number; max?: number } = {},
): Promise<number> {
  const v = await number({
    message,
    required: true,
    ...(opts.default !== undefined ? { default: opts.default } : {}),
    ...(opts.min !== undefined ? { min: opts.min } : {}),
    ...(opts.max !== undefined ? { max: opts.max } : {}),
  });
  return v ?? opts.default ?? 0;
}

export async function askYesNo(message: string, def = true): Promise<boolean> {
  return confirm({ message, default: def });
}

/** For destructive actions: the user must type the exact name to proceed. */
export async function confirmDangerous(message: string, typed: string): Promise<boolean> {
  const sure = await confirm({ message, default: false });
  if (!sure) return false;
  const answer = await input({ message: `Type "${typed}" to confirm (or leave empty to cancel):` });
  return answer.trim() === typed;
}

export async function pause(message = 'Press Enter to continue'): Promise<void> {
  if (!isInteractive()) return;
  await input({ message: `${message}`, theme: { prefix: '' } });
}
