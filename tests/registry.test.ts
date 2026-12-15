import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TOOLS } from '../tools/registry.ts';
import { createManagerProgram } from '../tools/rclone-manager/lib/commands/program.ts';
import { createMigrateProgram } from '../tools/pg-migrate/lib/command.ts';
import { createDownloadProgram } from '../tools/s3-download/lib/command.ts';
import { createTransferProgram } from '../tools/s3-transfer/lib/command.ts';

const read = (file: string): string => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json')) as { bin: Record<string, string>; scripts: Record<string, string> };
const folders = fs
  .readdirSync(new URL('../tools/', import.meta.url), { withFileTypes: true })
  .map((entry) => entry.name)
  .filter((name) => name !== 'lazy-dev' && fs.existsSync(new URL(`../tools/${name}/index.ts`, import.meta.url)));

describe('tool registry', () => {
  it('has every folder in tools/', () => {
    expect(TOOLS.map((t) => t.name).sort()).toEqual(folders.sort());
  });

  it.each(TOOLS)('$name is in package.json and documented', ({ name }) => {
    const entry = `tools/${name}/index.ts`;
    expect(pkg.bin[name]).toBe(entry);
    expect(pkg.scripts[name]).toBe(`node ${entry}`);
    expect(read('README.md')).toContain(`tools/${name}/README.md`);
    expect(read(`tools/${name}/README.md`).length).toBeGreaterThan(200);
  });

  it('names every program after its tool', () => {
    const programs = [
      createManagerProgram(false),
      createDownloadProgram(),
      createTransferProgram(),
      createMigrateProgram(),
    ];
    expect(programs.map((p) => p.name()).sort()).toEqual(folders.sort());
  });
});
