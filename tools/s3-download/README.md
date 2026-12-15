# s3-download

Downloads files from any S3-compatible storage (AWS S3, DigitalOcean
Spaces, MinIO, Cloudflare R2, Backblaze B2, Wasabi, Hetzner, Scaleway, ...) into a folder
you name, keeping the same folder structure as in the bucket.

See the [root README](../../README.md#setup) for setup. Run from the repo root:

```powershell
s3-download         # or: npm run s3-download
```

The first time, it asks for the provider, address, keys and bucket, and offers to save them. After that
you just pick the connection by name. Then choose what to download: everything, only the newest file,
files and folders from a tree, or numbers and patterns:

| Answer (also `--select`) | Downloads                                      |
| ------------------------ | ---------------------------------------------- |
| `all`                    | every file                                     |
| `3`                      | file number 3                                  |
| `1,4-7`                  | several numbers / ranges                       |
| `latest` / `latest:3`    | the newest file / newest three                 |
| `*.sql.gz` or `2026-12`  | files matching a pattern / containing the text |

Then it asks for the folder, shows a summary, and downloads with a live progress
display (per-file bars, total, speed, ETA). Files are written to `*.part` first and checked
against the size in the bucket; the bucket's timestamps are kept. Network errors are retried
3 times. Running it again skips files that are already there (resume), unless
`--overwrite`.

Without questions:

```powershell
s3-download -y --connection my-backups --select latest --out restore
s3-download -y --endpoint https://fra1.digitaloceanspaces.com --access-key KEY --secret-key SECRET --bucket my-backups --prefix db/ --select latest --out restore-2026-12
```

| Flag                           | Meaning                                                               |
| ------------------------------ | --------------------------------------------------------------------- |
| `--connection`                 | A saved connection; the other connection options change parts of it   |
| `--provider`                   | `aws`, `do`, `minio`, `r2`, `b2`, `wasabi`, `other`                   |
| `--endpoint`, `--region`       | Where the bucket is (empty endpoint = AWS S3)                         |
| `--access-key`, `--secret-key` | Credentials (or `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`)          |
| `--path-style`                 | Bucket in the URL path; needed by MinIO and most self-hosted servers  |
| `--bucket`, `--prefix`         | Bucket and folder inside it (`--bucket name/folder` works too)        |
| `--out`                        | Folder to download into                                               |
| `--select`                     | Which files, same syntax as the table above (default `all` with `-y`) |
| `--list`                       | Only list the files                                                   |
| `--overwrite`                  | Re-download files that already exist with the same size               |
| `--jobs <n>`                   | Parallel downloads (default 4)                                        |

All connection values can also come from `.env` (see `.env.example`). On Windows,
characters that are not allowed in file names (`: ? * " < > |`) are replaced with `_`.
