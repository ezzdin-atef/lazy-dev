import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { usageError } from '#shared/cli/options.ts';
import { EXIT } from '#shared/cli/program.ts';
import { TOOLS } from '../../registry.ts';

export const toolEntry = (name: string): string => fileURLToPath(new URL(`../../${name}/index.ts`, import.meta.url));

/** Run a tool in this terminal, as if it was started by name. Resolves to its exit code. */
export async function runTool(name: string, args: string[]): Promise<number> {
  if (!TOOLS.some((tool) => tool.name === name))
    throw usageError(`There is no tool named "${name}"`, `Use one of: ${TOOLS.map((t) => t.name).join(', ')}`);
  // Ctrl+C reaches both processes. Only the tool should act on it.
  const ignore = (): void => undefined;
  process.on('SIGINT', ignore);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [toolEntry(name), ...args], { stdio: 'inherit' });
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? EXIT.cancelled));
    });
  } finally {
    process.off('SIGINT', ignore);
  }
}
