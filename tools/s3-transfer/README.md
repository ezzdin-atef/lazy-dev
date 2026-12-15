# s3-transfer

Copies or moves files from one S3-compatible bucket to another, on the same provider or
across providers: DigitalOcean Spaces -> Cloudflare R2, AWS S3 -> Backblaze B2, MinIO ->
Wasabi, ... Files stream straight from source to target (large files as a multipart upload),
so nothing is saved on your machine and there is no size limit from your disk.

See the [root README](../../README.md#setup) for setup. Run from the repo root:

```powershell
s3-transfer         # or: npm run s3-transfer
```

## Interactive

1. **Source**: pick a saved connection, or connect a new one (provider, address, keys, bucket and an
   optional folder). A new one can be saved, also for `s3-download`.
2. **Target**: the same. You can also create a new bucket here.
3. Each bucket is listed right away, so a wrong key or name shows up before you pick anything.
4. **Pick files** in a folder tree. Everything starts selected; deselect what you don't want:

   ```text
   Select files to transfer  s3://my-space/ -> s3://my-bucket/
   space select   right/left open/close   a all   n none   i invert   / filter   enter done   q cancel
   ----------------------------------------------------------------------------------------
   > [~] v db/                                                     2/3 files    5.9 KB
     [ ]   > 2026-11/                                              0/1 files    1000 B
     [x]   > 2026-12/                                                2 files    4.9 KB
     [x] > img/                                                      2 files    8.8 KB
     [x]   readme.md                                          5.9 KB  2026-12-06 00:00
   ----------------------------------------------------------------------------------------
   Selected 5 / 6 files, 19.5 KB / 20.5 KB
   ```

   | Key                                               | Action                                                                                 |
   | ------------------------------------------------- | -------------------------------------------------------------------------------------- |
   | up / down (or `j` / `k`), PgUp / PgDn, Home / End | Move                                                                                   |
   | right / left (or `l` / `h`)                       | Open / close a folder, jump to the parent                                              |
   | space                                             | Select / deselect a file, or a whole folder                                            |
   | `a` / `n` / `i`                                   | Select all / none / invert                                                             |
   | `e` / `c`                                         | Open / close all folders                                                               |
   | `/`                                               | Filter by text; `a`/`n`/`i` and space then act only on matching files. `esc` clears it |
   | enter                                             | Done                                                                                   |
   | `q`                                               | Cancel                                                                                 |

   `[x]` = all selected, `[~]` = some, `[ ]` = none.

5. If files already exist on the target with the same size, choose to **skip** them (resume)
   or copy them again.
6. Choose **copy** (source stays as it is) or **move** (each file is deleted from the source
   only after its copy is verified on the target).
7. Check the summary and confirm. A live progress display shows each file, the total, speed
   and ETA.

Every copy is checked: the target size must match the source, or the file counts as failed.
Content type, cache control, content disposition/encoding/language and custom metadata
are kept. Network errors are retried 3 times. Ctrl+C stops; running the same command again
resumes, because files already on the target are skipped.

## Key mapping

Keys keep their path below the source folder. From folder `db/` to folder `backup/`:

```text
db/2026-12/dump.sql.gz  ->  backup/2026-12/dump.sql.gz
```

Empty folders (zero-byte `folder/` keys) are copied too when you copy everything.

## Without questions

With saved connections:

```powershell
s3-transfer -y --from-connection spaces --to-connection r2
```

Or with every value, here DigitalOcean Spaces -> Cloudflare R2:

```powershell
s3-transfer -y `
  --from-endpoint https://fra1.digitaloceanspaces.com --from-access-key DO_KEY --from-secret-key DO_SECRET --from-bucket my-space `
  --to-provider r2 --to-endpoint https://<account_id>.r2.cloudflarestorage.com --to-access-key R2_KEY --to-secret-key R2_SECRET --to-bucket my-bucket
```

Add `--dry-run` first to see what would be copied. Pick files with `--include` / `--exclude`
(both repeatable):

| Pattern       | Matches                                                 |
| ------------- | ------------------------------------------------------- |
| `logs/`       | everything in that folder                               |
| `*.gz`        | file names                                              |
| `db/**/*.sql` | paths (`*` stays inside a folder, `**` crosses folders) |
| `2026-12`     | any key containing the text                             |

## Options

| Flag                                     | Meaning                                                        |
| ---------------------------------------- | -------------------------------------------------------------- |
| `--from-connection`, `--to-connection`   | Saved connections; the other options change parts of them      |
| `--from-provider`, `--to-provider`       | `aws`, `do`, `minio`, `r2`, `b2`, `wasabi`, `other`            |
| `--from-endpoint`, `--to-endpoint`       | Server URL (empty = AWS S3)                                    |
| `--from-region`, `--to-region`           | Region (R2: `auto`)                                            |
| `--from-access-key`, `--from-secret-key` | Source credentials                                             |
| `--to-access-key`, `--to-secret-key`     | Target credentials                                             |
| `--from-path-style`, `--to-path-style`   | Bucket in the URL path (MinIO and most self-hosted servers)    |
| `--from-bucket`, `--to-bucket`           | Bucket (`bucket/folder` works too)                             |
| `--from-prefix`, `--to-prefix`           | Folder inside the bucket                                       |
| `--include`, `--exclude`                 | Pick files by pattern (see above)                              |
| `--move`                                 | Delete from the source after each verified copy                |
| `--overwrite`                            | Copy files that already exist on the target with the same size |
| `--dry-run`                              | Show the plan, change nothing                                  |
| `--jobs <n>`                             | Files in parallel (default 4)                                  |
| `-y, --yes`                              | No questions                                                   |

Every connection flag also has an env variable: `FROM_S3_*` for the source and `TO_S3_*`
for the target (`FROM_S3_ENDPOINT`, `TO_S3_BUCKET`, ...). See `.env.example`.

## Notes

- **R2**: create an API token with _Object Read & Write_ for the bucket; the endpoint is
  `https://<account_id>.r2.cloudflarestorage.com`, region `auto`.
- **DigitalOcean**: Spaces keys are under _API > Spaces Keys_; the endpoint is
  `https://<region>.digitaloceanspaces.com`.
- When source and target are on the same server with the same key, files are copied
  server-side (`CopyObject`), so no data goes through your machine.
- In move mode, files that were skipped because they already exist on the target are
  **not** deleted from the source. Re-run with `--overwrite --move` to move them too.
- ACLs (public-read etc.) are not copied; R2 and many other providers don't support them.
  Set public access on the target bucket instead.
