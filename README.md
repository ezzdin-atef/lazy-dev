# lazy-dev

🛋️ Working harder to work less.

A growing collection of interactive CLI scripts for the boring dev chores I'd rather not
do by hand. Every tool asks for what it needs, shows a summary before changing anything,
and can also run without questions (`-y`) for automation.

## Tools

| Tool | What it does |
| --- | --- |
| [`pg-migrate`](tools/pg-migrate/README.md) | Back up a PostgreSQL database and clone it (schema + data) to another server, e.g. Neon -> Coolify. No `pg_dump` needed. |
| [`s3-download`](tools/s3-download/README.md) | Download files from any S3-compatible bucket (AWS, DO Spaces, R2, MinIO, B2, ...) with progress, resume and file picking. |
| [`s3-transfer`](tools/s3-transfer/README.md) | Copy or move files between two S3-compatible buckets, even across providers (e.g. DigitalOcean -> R2), picking files in an interactive folder tree. |
| [`rclone-manager`](tools/rclone-manager/README.md) | Interactive rclone front-end for SFTP servers: manage remotes, browse, upload/download with a live dashboard, profiles, history and benchmarks. |

## Setup

Requires Node.js 22.22+.

```powershell
git clone https://github.com/ezzdin-atef/lazy-dev.git
cd lazy-dev
npm install
npm link            # optional: puts every tool on your PATH
```

Run a tool by name (after `npm link`) or through npm:

```powershell
pg-migrate --help
npm run s3-download -- --help
```

### Configuration

Tools read defaults from a `.env` file in the directory you run them from. Copy
`.env.example` to `.env` and fill in what you use; command-line flags always win.

## Layout

```text
lazy-dev/
├── tools/
│   ├── pg-migrate/
│   │   ├── index.js       # entry point (CLI)
│   │   ├── lib/           # code only this tool uses
│   │   └── README.md
│   ├── rclone-manager/
│   │   ├── index.ts       # TypeScript, run directly by Node (no build)
│   │   ├── lib/
│   │   └── tests/
│   ├── s3-download/
│   └── s3-transfer/
├── shared/                # helpers every tool can use
│   ├── prompt.js          # ask / askHidden / choose / confirm
│   ├── progress.js        # progress bars and spinner
│   ├── tree-select.js     # full-screen folder tree with checkboxes
│   ├── s3.js              # S3 client, providers, listing, error hints
│   ├── s3-connect.js      # S3 connection from flags/env or a wizard
│   └── util.js            # colors, logging, formatting, tables
├── .env.example
├── package.json           # the only package: all dependencies live here
├── tsconfig.json          # type checking for TypeScript tools (no emit)
└── eslint.config.js, .prettierrc.json, vitest.config.ts
```

## Adding a tool

1. Create `tools/<name>/index.js` (or `index.ts`) starting with `#!/usr/bin/env node`. Import shared
   helpers from `../../shared/*.js`; put tool-only modules in `tools/<name>/lib/`.
2. Register it in `package.json`:
   ```json
   "bin":     { "<name>": "tools/<name>/index.js" },
   "scripts": { "<name>": "node tools/<name>/index.js" }
   ```
3. Add its env variables (if any) to `.env.example` under its own heading.
4. Write `tools/<name>/README.md` and add a row to the [Tools](#tools) table above.
5. Run `npm link` again to pick up the new command.

Add dependencies to the root `package.json` only; tools never get their own `package.json` or
`node_modules`. TypeScript tools run as-is with Node's type stripping: use `.ts` import extensions
and only erasable syntax (`npm run typecheck` enforces it). `npm test`, `npm run lint` and
`npm run format` cover them.
