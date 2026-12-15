# rclone-manager

An interactive CLI around [rclone](https://rclone.org) for SFTP servers and Nextcloud: move,
manage and share files without remembering commands, flags, remote names or paths. Menus, searchable lists, file browsers
(local and remote), a live transfer dashboard, saved profiles, history and benchmarks. Every
interactive step also has a command-line flag, so it works in scripts too.

Windows + PowerShell is the primary target; macOS and Linux work the same way.

```text
╭──────────────────────────────────────────────────────────────╮
│                       🚀 Upload Manager                      │
├──────────────────────────────────────────────────────────────┤
│ Remote:      Web UAT                                         │
│ Source:      C:\projects\web\out                             │
│ Destination: Web UAT:/home/user/web-6080                     │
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

## Quick start

```powershell
npm run rclone-manager
```

After `npm link`, just `rclone-manager` from any folder. That is the only command you need; everything is in the menu:

1. **Connect a new server** (once): paste any address from your Nextcloud website, then sign in with
   your browser or with an app password. The address and sign-in are saved. SFTP servers work too.
2. From then on, pick the connection by name, then **Upload**, **Download**, **Browse** or **Share**.
3. After a transfer, save it with a name. Saved transfers are at the **top of the main menu**, so the
   next deploy is open, Enter, Enter.

Signing in with the browser needs no password: Nextcloud issues an app password just for this tool,
which you can revoke at any time on the website under _Settings > Security_ (deleting the remote here
offers to do it for you).

## Nextcloud from scripts

The same things work as commands:

```powershell
rclone-manager connect https://cloud.example.com
rclone-manager upload -r Work -s ./out/ -d Builds/production -y
rclone-manager share add Builds/production --with sara.ali --can edit --expires 30d
rclone-manager share add Reports/q4.pdf --group Developers      # view only unless --can edit
rclone-manager share list                                       # what you share, with ids
rclone-manager share list --incoming                            # what others share with you
rclone-manager share update 12 --can view --expires none
rclone-manager share remove 12
```

- `--with` takes a username, email or exact full name. Anything ambiguous stops with suggestions, and
  nothing is shared until every name is resolved. Leave it out to search for people interactively.
- Every share prints a link that works for the people it is shared with. Public links are not supported.
- `connect --no-browser` prints the sign-in address. `connect --user <login>` uses an app password you
  created yourself (asked for, or read from `RCLONE_MANAGER_APP_PASSWORD`). `--replace` signs in again.
- Large uploads are sent in chunks. Raise _Nextcloud chunk size_ in the advanced settings (e.g. `50Mi`)
  if your server allows it; uploads use one stream per file, so streams only speed up downloads.

## Usage

```powershell
rclone-manager                 # main menu
rclone-manager upload          # guided upload
rclone-manager download        # guided download
rclone-manager browse          # remote file explorer
rclone-manager connect         # add a Nextcloud account
rclone-manager share           # share Nextcloud files, see and change existing shares
rclone-manager remotes         # manage servers (create / edit / rename / delete / test)
rclone-manager profile         # saved transfers
rclone-manager history         # past transfers: search, filter, repeat, retry
rclone-manager benchmark       # compare stream counts, get a preset recommendation
rclone-manager presets         # transfer presets
rclone-manager settings        # preferences
rclone-manager doctor          # check rclone, config, folders, terminal
```

Quick file commands work on every remote, and use the default remote without `--remote`:

```powershell
rclone-manager ls Reports --json
rclone-manager mkdir Reports/2027
rclone-manager mv Reports/draft.docx Reports/2027/          # into a folder; never overwrites
rclone-manager cp Reports/template.docx Reports/q1.docx
rclone-manager rm Reports/old -y
```

Anything you leave out is asked for when the terminal is interactive. In scripts/CI, pass it as flags:

```powershell
rclone-manager upload --remote "Web UAT" --source ./out.zip --destination /home/user/web-6080/ --streams 8
rclone-manager upload -r prod -s ./dist/ -d /var/www/app -p Fast -y           # contents of dist
rclone-manager upload -r prod -s ./a.txt -s ./b.txt -d uploads --dry-run      # several files
rclone-manager download -r prod -s /var/log/app/ -d C:\logs --exclude "*.gz" -y
rclone-manager profile run "Deploy Web UAT" -y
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

Exit codes: `0` success, `1` failure, `2` wrong or missing options, `130` cancelled.

## What it does

- **Remotes** come straight from your normal rclone config: existing remotes show up automatically,
  and new ones are written there. The SFTP wizard asks for host, port, user, auth method (password,
  private key or SSH agent), default directory, host key verification and optional advanced options,
  then offers a connection test. Names with spaces are fine.
- **Upload / download**: pick a remote (or create one inline), browse local folders (drives,
  hidden files, search, sizes, multi-select, pasted Windows paths, recent paths) and remote folders
  (create directories, default dir, recent destinations), review a summary with file count and total size (change the preset or
  advanced settings there; the last used ones are the default), then watch the live dashboard.
- **Presets**: Standard (1 stream / 4 files), Fast (4/4), High Performance (8/8), Maximum
  Performance (16/8), or Custom. These are starting points, not promises: more concurrency means
  more load on the server and network and is not always faster. Use the benchmark to measure.
- **Advanced settings**: multi-thread streams, cutoff and chunk size, concurrent transfers and
  checkers, SFTP concurrency and chunk size, bandwidth limit, retries, timeouts, include/exclude
  patterns, existing-file behaviour, dry run. Your last choices are remembered (except dry run and filters).
- **Remote browser**: navigate, download, upload into the current folder, create, rename, move, copy
  and delete (with typed confirmation), share and open in the browser (Nextcloud), refresh, file details, copy `remote:path` to the clipboard.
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
config. SSH keys or an SSH agent avoid storing a password at all. For Nextcloud, only a revocable app
password is stored. It is read back in memory when a sharing command needs it.

### Resuming

rclone skips files that already arrived complete, so retrying a failed or cancelled transfer only
sends what is missing. A single file interrupted half-way is sent again from the start:
rclone does not resume partial uploads byte by byte, and this tool does not pretend otherwise.

## Files

Everything is in one folder in your home directory, `~/.my-scripts/rclone-manager`
(`C:\Users\<you>\.my-scripts\rclone-manager` on Windows):

| File            | What                                        |
| --------------- | ------------------------------------------- |
| `settings.json` | Preferences, default and recent folders     |
| `profiles.json` | Saved transfers                             |
| `history.json`  | Past transfers                              |
| `logs/`, `bin/` | Logs, and rclone itself if this tool got it |

Files from the older per-OS folders (e.g. `%APPDATA%\rclone-manager`) are copied over on the first run.
Connections and their passwords stay in rclone's own config file, so plain `rclone` can use them too.
Set `RCLONE_MANAGER_HOME` to use another folder.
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

Run these from the repo root (they cover every tool):

```powershell
npm test             # unit + integration tests (integration tests use a mock rclone)
npm run check        # types, lint, formatting and tests
npm run format       # fix the formatting
```

The code must stay runnable by Node without a build: use `.ts` import extensions and only
erasable TypeScript syntax (no enums, namespaces or constructor parameter properties).
`tsconfig.json` enforces this with `erasableSyntaxOnly`.

```text
tools/rclone-manager/
├── index.ts              # starts the program
├── lib/
│   ├── app/context.ts    # wiring: settings, stores, rclone discovery, config unlock
│   ├── commands/         # one file per CLI command, grouped in program.ts
│   ├── services/         # business logic + rclone integration (no UI)
│   │   ├── rclone.service.ts     # spawn wrapper, version/flag detection, private rc API
│   │   ├── transfer.service.ts   # command builder (pure) + JSON stats parser + runner
│   │   ├── remote.service.ts     # rclone config: list/create/update/rename/delete
│   │   ├── remote-fs.service.ts  # lsjson, mkdir, moveto, copyto, deletefile, purge, size
│   │   ├── nextcloud/            # addresses, browser sign-in, shares, signed-in API client
│   │   ├── benchmark.service.ts, connection.service.ts, installer.service.ts
│   │   └── settings/history/profile/filesystem services
│   ├── ui/               # forms, browsers, dashboard, menus
│   ├── workflows/        # upload/download flows, review + run + history
│   ├── schemas/          # zod schemas for settings, transfers, history, remotes
│   ├── config/           # app paths, presets
│   └── utils/            # rclone errors, paths, logger, zip
└── tests/                # what several tools need (prompts, tables, formatting) is in shared/
    ├── unit/             # command generation, validation, parsing
    ├── integration/      # services against a mock rclone and a mock Nextcloud
    └── fixtures/
```
