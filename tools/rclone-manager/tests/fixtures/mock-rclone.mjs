#!/usr/bin/env node
// A tiny stand-in for rclone used by integration tests. Behaviour is controlled with MOCK_* env vars.
// Every invocation is appended to MOCK_LOG (one JSON array of args per line) so tests can assert on arguments.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (process.env.MOCK_LOG) fs.appendFileSync(process.env.MOCK_LOG, `${JSON.stringify(args)}\n`);

const out = (s) => process.stdout.write(s);
const err = (s) => process.stderr.write(s);
const log = (obj) => err(`${JSON.stringify({ time: new Date().toISOString(), source: 'mock', ...obj })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cmd = args[0];
const sub = args[1];

if (cmd === 'version') {
  out('rclone v1.66.0\n- os/type: mock\n');
  process.exit(0);
}
if (cmd === 'help' && sub === 'flags') {
  for (const f of (
    process.env.MOCK_FLAGS ??
    'transfers,checkers,multi-thread-streams,multi-thread-cutoff,multi-thread-chunk-size,sftp-concurrency,sftp-chunk-size,bwlimit,retries,low-level-retries,contimeout,timeout,ignore-existing,update,ignore-times,dry-run,filter,use-json-log,log-level,stats,stats-log-level'
  ).split(',')) {
    out(`      --${f} string   mock flag\n`);
  }
  process.exit(0);
}
if (cmd === 'config' && sub === 'dump') {
  if (process.env.MOCK_ENCRYPTED && process.env.RCLONE_CONFIG_PASS !== 'right') {
    err('Failed to load config file: unable to decrypt configuration and not allowed to ask for password\n');
    process.exit(1);
  }
  out(
    JSON.stringify({
      'Web UAT': {
        type: 'sftp',
        host: '10.0.0.5',
        user: 'deploy',
        port: '2222',
        pass: 'OBSCUREDxyz',
        key_file_pass: 'abc',
      },
      backups: { type: 's3', provider: 'AWS', secret_access_key: 'SECRET', access_key_id: 'AKIA' },
    }),
  );
  process.exit(0);
}
if (cmd === 'config' && sub === 'file') {
  out('Configuration file is stored at:\n/mock/rclone.conf\n');
  process.exit(0);
}
if (cmd === 'lsjson') {
  if (process.env.MOCK_LS_ERROR) {
    err(`2026/01/01 ERROR : ${process.env.MOCK_LS_ERROR}\n`);
    process.exit(3);
  }
  if (args.includes('--stat')) {
    out(JSON.stringify({ Path: 'x', Name: 'x', Size: 1, ModTime: '2026-01-01T00:00:00Z', IsDir: true }));
    process.exit(0);
  }
  out(
    JSON.stringify([
      {
        Path: 'zeta.txt',
        Name: 'zeta.txt',
        Size: 10,
        MimeType: 'text/plain',
        ModTime: '2026-01-01T00:00:00Z',
        IsDir: false,
      },
      { Path: 'alpha', Name: 'alpha', Size: -1, ModTime: '2026-01-01T00:00:00Z', IsDir: true },
      { Path: 'Beta.bin', Name: 'Beta.bin', Size: 2048, ModTime: '2026-01-01T00:00:00Z', IsDir: false },
    ]),
  );
  process.exit(0);
}
if (cmd === 'size') {
  out(JSON.stringify({ count: 2, bytes: 3000, sizeless: 0 }));
  process.exit(0);
}
if (cmd === 'copy' || cmd === 'copyto') {
  const total = 3000;
  const steps = Number(process.env.MOCK_STEPS ?? 3);
  process.on('SIGTERM', () => process.exit(143));
  for (let i = 1; i <= steps; i++) {
    await sleep(Number(process.env.MOCK_DELAY ?? 20));
    const bytes = Math.round((total * i) / steps);
    log({
      level: 'notice',
      msg: 'stats',
      stats: {
        bytes,
        totalBytes: total,
        speed: 1000,
        eta: (total - bytes) / 1000,
        elapsedTime: i * 0.5,
        transfers: i === steps && !process.env.MOCK_COPY_FAIL ? 2 : 0,
        totalTransfers: 2,
        checks: 0,
        errors: 0,
        transferring:
          i === steps
            ? []
            : [{ name: 'a.bin', percentage: Math.round((bytes / total) * 100), bytes, size: total, speed: 1000 }],
      },
    });
  }
  if (process.env.MOCK_COPY_FAIL) {
    log({ level: 'error', msg: 'Attempt 1/3 failed with 1 errors and: x' });
    log({ level: 'error', msg: process.env.MOCK_COPY_FAIL, object: 'a.bin' });
    process.exit(1);
  }
  log({ level: 'info', msg: 'Copied (new)', object: 'a.bin', size: 2000 });
  log({ level: 'info', msg: 'Copied (new)', object: 'b.txt', size: 1000 });
  process.exit(0);
}
err(`mock rclone: unsupported command ${args.join(' ')}\n`);
process.exit(2);
