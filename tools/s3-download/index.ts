#!/usr/bin/env node
import { loadEnvFile } from '#shared/cli/options.ts';
import { runProgram } from '#shared/cli/program.ts';
import { createDownloadProgram } from './lib/command.ts';

loadEnvFile();
await runProgram(createDownloadProgram());
