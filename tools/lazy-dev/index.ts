#!/usr/bin/env node
import { createProgram, runAction, runProgram } from '#shared/cli/program.ts';
import { usageError } from '#shared/cli/options.ts';
import { c, out } from '#shared/ui/theme.ts';
import { choose, isInteractive, Separator } from '#shared/ui/prompts.ts';
import { TOOLS } from '../registry.ts';
import { runTool } from './lib/run-tool.ts';

const list = TOOLS.map((tool) => `  ${tool.name.padEnd(16)}${tool.description}`).join('\n');

const program = createProgram('lazy-dev', 'Every tool in one menu. Run without arguments to pick one.')
  .argument('[tool]', 'start this tool right away')
  .argument('[options...]', 'passed on to the tool')
  .passThroughOptions()
  .addHelpText('after', `\nTools:\n${list}\n\nExample: lazy-dev s3-download --list`)
  .action((name: string | undefined, options: string[]) =>
    runAction(async () => {
      if (name) return runTool(name, options);
      if (!isInteractive())
        throw usageError('The menu needs a terminal', `Name a tool: ${TOOLS.map((t) => t.name).join(', ')}`);
      await toolMenu();
    }),
  );

async function toolMenu(): Promise<void> {
  out.heading('lazy-dev');
  let last: string | undefined;
  for (;;) {
    const picked = await choose<string>(
      'What do you want to do?',
      [
        ...TOOLS.map((tool) => ({ name: `${tool.title}  ${c.dim(tool.description)}`, value: tool.name })),
        new Separator(),
        { name: '🚪 Exit', value: 'exit' },
      ],
      last ? { default: last } : {},
    );
    if (picked === 'exit') return;
    last = picked;
    await runTool(picked, []);
    out.line();
  }
}

await runProgram(program);
