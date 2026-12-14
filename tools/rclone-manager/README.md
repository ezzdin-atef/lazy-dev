# rclone-manager

An interactive CLI around [rclone](https://rclone.org) for managing SFTP servers and moving files
without remembering commands, flags, remote names or paths. Menus, searchable lists, file browsers
(local and remote), a live transfer dashboard, saved profiles, history and benchmarks. Every
interactive step also has a command-line flag, so it works in scripts too.

Windows + PowerShell is the primary target; macOS and Linux work the same way.

```text
╭──────────────────────────────────────────────────────────────╮
│                       🚀 Upload Manager                      │
├──────────────────────────────────────────────────────────────┤
│ Remote:      WNH UAT                                         │
│ Source:      C:\projects\wnh\out                             │
│ Destination: WNH UAT:/home/user/wnh-6080                     │
│ Preset:      High Performance · 8 stream(s) · 8 parallel ... │
├──────────────────────────────────────────────────────────────┤
│ Progress:    ████████████████░░░░░░░░░░░░░░░░░░░░░░░░  40%   │
│ Transferred: 400.0 MB / 1.0 GB                               │
│ Speed:       2.4 MB/s                                        │
│ ...                                                          │
╰──────────────────────────────────────────────────────────────╯
Press Ctrl+C to cancel safely.
```

## Install

Part of the repo's single package: no separate install or build. Requires **Node.js 22.22+**
(the TypeScript source runs directly with Node's built-in type stripping). rclone itself is
optional up front: if it is missing, rclone-manager offers to download the official build for your
OS/CPU, verifies it against the release `SHA256SUMS`, and installs it in your user folder (no admin
rights).

```powershell
# from the repo root
npm install
npm link                       # optional: puts `rclone-manager` (and the other tools) on your PATH
npm run rclone-manager         # or: node tools/rclone-manager/index.ts
```

## Usage

```powershell
rclone-manager                 # main menu
rclone-manager upload          # guided upload
rclone-manager download        # guided download
rclone-manager browse          # remote file explorer
rclone-manager remotes         # manage servers (create / edit / rename / delete / test)
rclone-manager profile         # saved transfers
rclone-manager history         # past transfers: search, filter, repeat, retry
rclone-manager benchmark       # compare stream counts, get a preset recommendation
rclone-manager presets         # transfer presets
rclone-manager settings        # preferences
rclone-manager doctor          # check rclone, config, folders, terminal
```

Anything you leave out is asked for when the terminal is interactive. In scripts/CI, pass it as flags:

```powershell
rclone-manager upload --remote "WNH UAT" --source ./out.zip --destination /home/user/wnh-6080/ --streams 8
rclone-manager upload -r prod -s ./dist/ -d /var/www/app -p Fast -y           # contents of dist
rclone-manager upload -r prod -s ./a.txt -s ./b.txt -d uploads --dry-run      # several files
rclone-manager download -r prod -s /var/log/app/ -d C:\logs --exclude "*.gz" -y
rclone-manager profile run "Deploy WNH UAT" -y
rclone-manager history rerun 548bdfb3
rclone-manager benchmark -r prod --size 100M --streams 1,4,8 --dir /tmp -y
rclone-manager remotes list --json
```

**Source paths** follow the rsync convention: `./dist/` (trailing slash) copies the _contents_ of
`dist`; `./dist` copies the folder itself (creating `dist/` at the destination). Remote paths that
start with `/` are absolute; others are relative to the login directory.

Common transfer flags: `--preset`, `--streams`, `--transfers`, `--checkers`, `--bwlimit`,
`--include`/`--exclude` (repeatable), `--existing different|skip|update|always`, `--retries`,
`--dry-run`, `--yes`. Run `rclone-manager upload --help` for the full list.

Exit codes: `0` success, `1` failure, `130` cancelled.

## What it does

- **Remotes** come straight from your normal rclone config: existing remotes show up automatically,
  and new ones are written there. The SFTP wizard asks for host, port, user, auth method (password,
  private key or SSH agent), default directory, host key verification and optional advanced options,
  then offers a connection test. Names with spaces are fine.
- **Upload / download**: pick a remote (or create one inline), browse local folders (drives,
  hidden files, search, sizes, multi-select, pasted Windows paths, recent paths) and remote folders
  (create directories, default dir, recent destinations), choose a preset, optionally tweak advanced
  settings, review a summary with file count and total size, then watch the live dashboard.
- **Presets**: Standard (1 stream / 4 files), Fast (4/4), High Performance (8/8), Maximum
  Performance (16/8), or Custom. These are starting points, not promises: more concurrency means
  more load on the server and network and is not always faster. Use the benchmark to measure.
- **Advanced settings**: multi-thread streams, cutoff and chunk size, concurrent transfers and
  checkers, SFTP concurrency and chunk size, bandwidth limit, retries, timeouts, include/exclude
  patterns, existing-file behaviour, dry run. Your last choices are remembered (except dry run and filters).
- **Remote browser**: navigate, download, upload into the current folder, create, rename and delete
  (with typed confirmation), refresh, file details, copy `remote:path` to the clipboard.
- **Profiles**: save any reviewed transfer and run it again from the menu or with `profile run`.
- **History**: every transfer with timings, bytes, speed, status and errors; search, filter, repeat, retry.
- **Benchmark**: uploads/downloads a random test file with each stream count into a temporary
  `.rclone-manager-bench-*` folder (removed afterwards), shows a comparison table and recommends the
  smallest stream count within 10% of the best result.

## Safety

- Transfers always use `rclone copy`: nothing at the destination is ever deleted by a transfer.
  Deleting files or remotes is only possible from explicit menu actions that require typing a
  confirmation.
- rclone is run with `spawn` and argument arrays, never through a shell, so paths with spaces or
  special characters are passed exactly and cannot inject commands.
- **Credentials never appear in process arguments, logs, history or app settings.** Remote changes
  go through a short-lived private `rclone rcd` on `127.0.0.1` with random credentials passed by
  environment variable; passwords travel in the HTTP request body. Secret config values are always
  shown as `•••••• (hidden)`.
- rclone is started with `RCLONE_ASK_PASSWORD=false`, so it can never hang waiting for input. If your
  rclone config is encrypted, rclone-manager asks for the password once and keeps it in memory for
  the session (or set `RCLONE_CONFIG_PASS`).

### Obscured vs encrypted passwords

rclone always **obscures** passwords in its config file. That stops someone reading them at a
glance, but it is _not_ encryption: anyone who can read the file can recover them. To protect the
file properly, run `rclone config` and choose _Set configuration password_ to **encrypt** the whole
config. SSH keys or an SSH agent avoid storing a password at all.

### Resuming

rclone skips files that already arrived complete, so retrying a failed or cancelled transfer only
sends what is missing. A single file interrupted half-way over SFTP is sent again from the start:
rclone does not resume partial SFTP uploads byte by byte, and this tool does not pretend otherwise.

## Files

| What                          | Windows                         | macOS                                          | Linux                             |
| ----------------------------- | ------------------------------- | ---------------------------------------------- | --------------------------------- |
| Settings, profiles            | `%APPDATA%\rclone-manager`      | `~/Library/Preferences/rclone-manager`         | `$XDG_CONFIG_HOME/rclone-manager` |
| History, logs, managed rclone | `%LOCALAPPDATA%\rclone-manager` | `~/Library/Application Support/rclone-manager` | `$XDG_DATA_HOME/rclone-manager`   |

Set `RCLONE_MANAGER_HOME` to keep everything in one folder (portable installs, tests).
`RCLONE_MANAGER_RCLONE` points at a specific rclone executable. `rclone-manager settings path`
prints the locations in use.

rclone is looked for in: the path saved in settings, `RCLONE_MANAGER_RCLONE`, `PATH`, the managed
install folder, and common install places (scoop, winget, chocolatey, `~/tools/rclone`, Homebrew,
`~/.local/bin`, ...).

## Troubleshooting

`rclone-manager doctor` checks Node, rclone (version and supported flags), the rclone config, the
app folders and the terminal. Errors from rclone are translated into a plain explanation with a
suggested fix (bad credentials, host key problems, refused or timed-out connections, permissions,
missing paths, full disks, unsupported flags, encrypted config...). Flags that your rclone version
does not support are detected up front and skipped with a warning. Multi-stream SFTP uploads need
rclone 1.64+.

## Development

Run these from the repo root (they cover the TypeScript tools):

```powershell
npm test             # unit + integration tests (integration tests use a mock rclone)
npm run typecheck
npm run lint
npm run format
```

The code must stay runnable by Node without a build: use `.ts` import extensions and only
erasable TypeScript syntax (no enums, namespaces or constructor parameter properties).
`tsconfig.json` enforces this with `erasableSyntaxOnly`.

```text
tools/rclone-manager/
├── index.ts              # commander entry point
├── lib/
│   ├── app/context.ts    # wiring: settings, stores, rclone discovery, config unlock
│   ├── commands/         # one file per CLI command
│   ├── services/         # business logic + rclone integration (no UI)
│   │   ├── rclone.service.ts     # spawn wrapper, version/flag detection, private rc API
│   │   ├── transfer.service.ts   # command builder (pure) + JSON stats parser + runner
│   │   ├── remote.service.ts     # rclone config: list/create/update/rename/delete
│   │   ├── remote-fs.service.ts  # lsjson, mkdir, moveto, deletefile, purge, size
│   │   ├── benchmark.service.ts, connection.service.ts, installer.service.ts
│   │   └── settings/history/profile/filesystem services
│   ├── ui/               # prompts, browsers, dashboard, menus, components
│   ├── workflows/        # upload/download flows, review + run + history
│   ├── schemas/          # zod schemas for settings, transfers, history, remotes
│   ├── config/           # app paths, presets, JSON store
│   └── utils/            # formatting, errors, process, paths, logger, zip
└── tests/
    ├── unit/             # command generation, validation, parsing
    ├── integration/      # services against tests/fixtures/mock-rclone.mjs
    └── fixtures/
```
