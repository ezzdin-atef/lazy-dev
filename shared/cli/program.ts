import { Command, CommanderError } from 'commander';
import { AppError, isCancel } from '#shared/errors.ts';
import { printAppError } from '#shared/ui/print-error.ts';
import { c, out } from '#shared/ui/theme.ts';
import { VERSION } from '#shared/version.ts';

/** The same exit codes for every tool, so scripts can rely on them. */
export const EXIT = { ok: 0, failed: 1, usage: 2, cancelled: 130 } as const;

/** A command line with the house style: -v, -h, suggestions for typos, and a pointer to --help on mistakes. */
export function createProgram(name: string, description: string): Command {
  return new Command(name)
    .description(description)
    .version(VERSION, '-v, --version')
    .helpOption('-h, --help', 'show this help')
    .configureHelp({ styleTitle: (title) => c.bold(title) })
    .showHelpAfterError(`(run "${name} --help" to see every option)`)
    .exitOverride();
}

/** Parse the arguments and run the matching action. Mistakes in the arguments exit with code 2. */
export async function runProgram(program: Command, argv = process.argv): Promise<void> {
  process.on('exit', showCursor);
  try {
    await program.parseAsync(argv);
  } catch (err) {
    if (!(err instanceof CommanderError)) throw err;
    // Commander has already printed the help or the mistake.
    process.exitCode = err.exitCode === 0 ? EXIT.ok : EXIT.usage;
  }
}

function showCursor(): void {
  if (process.stdout.isTTY) process.stdout.write('\x1b[?25h');
}

function reportUnknownError(err: unknown): void {
  if (err instanceof AppError) return printAppError(err);
  const error = err instanceof Error ? err : new Error(String(err));
  printAppError(
    new AppError('UNKNOWN', error.message || error.name, {
      ...(process.env.DEBUG ? { detail: error.stack ?? '' } : { hint: 'Set DEBUG=1 to see where this happened.' }),
    }),
  );
}

/** Error boundary of a command: friendly errors, the right exit code, and Ctrl+C is not an error. */
export async function runAction(
  action: () => Promise<number | void>,
  reportError: (err: unknown) => void = reportUnknownError,
): Promise<void> {
  try {
    const code = await action();
    if (code) process.exitCode = code;
  } catch (err) {
    if (isCancel(err)) {
      out.line(c.dim('Cancelled.'));
      process.exitCode = EXIT.cancelled;
      return;
    }
    reportError(err);
    process.exitCode = err instanceof AppError && err.code === 'USAGE' ? EXIT.usage : EXIT.failed;
  }
}
