# lazy-dev

🛋️ Working harder to work less.

A growing collection of interactive CLI scripts for the boring dev chores I'd rather not
do by hand. Every tool asks for what it needs, shows a summary before changing anything,
and can also run without questions (`-y`) for automation.

## Tools

| Tool                                               | What it does                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`pg-migrate`](tools/pg-migrate/README.md)         | PostgreSQL chores: clone a database (schema + data) to another server, e.g. Neon -> Coolify; create a UTF8 database with its own user; browse databases, tables and rows; list the databases of a connection and download any or all of them as SQL; save connections to remote servers. No `pg_dump` needed. |
| [`s3-download`](tools/s3-download/README.md)       | Download files from any S3-compatible bucket (AWS, DO Spaces, R2, MinIO, B2, ...) with progress, resume and file picking.                                                                                                                                                                                     |
| [`s3-transfer`](tools/s3-transfer/README.md)       | Copy or move files between two S3-compatible buckets, even across providers (e.g. DigitalOcean -> R2), picking files in an interactive folder tree.                                                                                                                                                           |
| [`rclone-manager`](tools/rclone-manager/README.md) | Interactive rclone front-end for SFTP servers and Nextcloud: browser sign-in, browse, upload/download with a live dashboard, share with colleagues, profiles, history and benchmarks.                                                                                                                         |

## Setup

Requires Node.js 22.22+.

```powershell
git clone https://github.com/ezzdin-atef/lazy-dev.git
cd lazy-dev
npm install
npm link            # optional: puts every tool on your PATH
```

## Usage

After `npm link`, from any folder:

```powershell
lazy-dev                    # menu with every tool
s3-download                 # or start one directly
s3-download --help          # every option
```

Without `npm link`, from the repo folder: `npm start`, `npm run s3-download` or
`npm run s3-download -- --help`.

The linked commands point to this repo, so code changes apply right away. Run `npm link` again after
moving the repo or adding a tool, and `npm uninstall -g lazy-dev` to remove the commands. For a shorter
name, add `Set-Alias ld lazy-dev` to your PowerShell profile (`notepad $PROFILE`).

Downloads and backups go to the folder you run the command in, unless you choose another one.

### What every tool has in common

- **Saved connections.** After a new connection works (typed in or from `.env`), the tool offers to save
  it. Next time you pick it by name. You can edit, rename and remove saved ones in the same menu.
  `s3-download` and `s3-transfer` share one list.
- **Files in your user folder.** Everything is kept in `~/.my-scripts/<tool>` (`~/.my-scripts/s3` for the
  S3 tools). Set `MY_SCRIPTS_HOME` to use another folder. S3 keys and database passwords in
  `connections.json` are plain text, so keep that folder private.
- **Automation.** `-y` asks nothing. Values come from options, then a saved connection, then the
  environment. The S3 tools and `pg-migrate` also read a `.env` file in the current folder: copy
  `.env.example` to `.env` and fill in what you use.
- **Exit codes.** 0 = done, 1 = failed, 2 = wrong or missing options, 130 = cancelled.
- **Errors** say what to do next. Set `DEBUG=1` to also see where an unexpected one happened
  (`rclone-manager` writes these to its log file).

## Layout

```text
lazy-dev/
├── tools/
│   ├── registry.ts        # the list of tools, used by the menu
│   ├── lazy-dev/          # the menu itself (npm start)
│   └── <tool>/
│       ├── index.ts       # starts the program, nothing else
│       ├── lib/           # code only this tool uses: options, workflow, services
│       ├── tests/
│       └── README.md
├── shared/                # what every tool can use, imported as #shared/...
│   ├── cli/               # program setup, option parsers, exit codes
│   ├── errors.ts          # AppError: message + code + hint on how to fix it
│   ├── ui/                # prompts, colors, tables, spinner, progress, folder tree
│   ├── storage/           # ~/.my-scripts, JSON files, saved connections
│   ├── s3/                # providers, connections, client, transfer queue
│   └── utils/             # formatting, retry, processes
├── tests/                 # checks that the registry, package.json and docs agree
└── package.json           # the only package: all dependencies live here
```

Everything is TypeScript that Node runs directly, without a build step.

## Adding a tool

1. Create `tools/<name>/index.ts`:
   ```ts
   #!/usr/bin/env node
   import { createProgram, runAction, runProgram } from '#shared/cli/program.ts';

   await runProgram(
     createProgram('<name>', 'What it does.').action(() =>
       runAction(async () => {
         // throw new AppError(code, message, { hint }) for expected problems
       }),
     ),
   );
   ```
   Put the rest in `tools/<name>/lib/`, and anything a second tool needs in `shared/`.
2. Add it to `tools/registry.ts`, and to `bin` and `scripts` in `package.json`.
3. Write `tools/<name>/README.md` and add a row to the [Tools](#tools) table.
4. Add its environment variables (if any) to `.env.example`.
5. Run `npm run check`: types, lint, formatting and tests. It also fails when step 2 or 3 was forgotten.

Add dependencies to the root `package.json` only. Use `.ts` import extensions and only erasable syntax
(no enums or parameter properties); `npm run typecheck` enforces it.
