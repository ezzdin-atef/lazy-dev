import ora from 'ora';
import { isInteractive } from '../prompts/common.ts';

/** Run `fn` with a spinner (or a plain line in non-interactive terminals). The spinner never swallows errors. */
export async function withSpinner<T>(
  text: string,
  fn: () => Promise<T>,
  opts: { success?: string | ((v: T) => string) } = {},
): Promise<T> {
  if (!isInteractive()) {
    process.stderr.write(`${text}...\n`);
    return fn();
  }
  const spinner = ora({ text, discardStdin: false }).start();
  try {
    const value = await fn();
    const msg = typeof opts.success === 'function' ? opts.success(value) : opts.success;
    if (msg) spinner.succeed(msg);
    else spinner.stop();
    return value;
  } catch (err) {
    spinner.stop();
    throw err;
  }
}
