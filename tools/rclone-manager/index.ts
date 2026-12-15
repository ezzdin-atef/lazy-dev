#!/usr/bin/env node
import { runProgram } from '#shared/cli/program.ts';
import { createManagerProgram } from './lib/commands/program.ts';

await runProgram(createManagerProgram(process.argv.length > 2));
