import ora from 'ora';
import { isInteractive } from './prompts.ts';

/**
 * Run `fn` with a spinner (or a plain line in non-interactive terminals). The spinner never swallows errors.
 * `fn` can change the text while it works.
 */
export async function withSpinner<T>(
  text: string,
  fn: (setText: (text: string) => void) => Promise<T>,
  opts: { success?: string | ((v: T) => string) } = {},
): Promise<T> {
  if (!isInteractive()) {
    process.stderr.write(`${text}...\n`);
    return fn(() => undefined);
  }
  const spinner = ora({ text, discardStdin: false }).start();
  try {
    const value = await fn((t) => (spinner.text = t));
    const msg = typeof opts.success === 'function' ? opts.success(value) : opts.success;
    if (msg) spinner.succeed(msg);
    else spinner.stop();
    return value;
  } catch (err) {
    spinner.stop();
    throw err;
  }
}
