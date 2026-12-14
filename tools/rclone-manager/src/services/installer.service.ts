import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { extractZipEntry, listZipEntries } from '../utils/zip.js';

const BASE = 'https://downloads.rclone.org';

export interface ReleaseAsset {
  version: string;
  file: string;
  url: string;
  sumsUrl: string;
}

export function platformSlug(platform = process.platform, arch = process.arch): { os: string; arch: string } {
  const osMap: Record<string, string> = {
    win32: 'windows',
    darwin: 'osx',
    linux: 'linux',
    freebsd: 'freebsd',
    openbsd: 'openbsd',
  };
  const archMap: Record<string, string> = { x64: 'amd64', arm64: 'arm64', ia32: '386', arm: 'arm-v7' };
  const o = osMap[platform];
  const a = archMap[arch];
  if (!o || !a) {
    throw new AppError('DOWNLOAD_FAILED', `No official rclone build for ${platform}/${arch}`, {
      hint: 'Install rclone manually from https://rclone.org/downloads/ and set its path in Settings.',
    });
  }
  return { os: o, arch: a };
}

export function assetFor(version: string, platform = process.platform, arch = process.arch): ReleaseAsset {
  const v = version.startsWith('v') ? version : `v${version}`;
  const slug = platformSlug(platform, arch);
  const file = `rclone-${v}-${slug.os}-${slug.arch}.zip`;
  return { version: v, file, url: `${BASE}/${v}/${file}`, sumsUrl: `${BASE}/${v}/SHA256SUMS` };
}

/** Find the checksum for `file` in a SHA256SUMS document (plain or PGP clear-signed). */
export function findChecksum(sums: string, file: string): string | undefined {
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([a-f0-9]{64})\s+\*?(\S+)$/i.exec(line.trim());
    if (m && m[2] === file) return m[1]!.toLowerCase();
  }
  return undefined;
}

export async function latestVersion(): Promise<string> {
  const res = await fetch(`${BASE}/version.txt`);
  if (!res.ok) throw new AppError('DOWNLOAD_FAILED', `Could not check the latest rclone version (HTTP ${res.status})`);
  const m = /v\d+\.\d+\.\d+/.exec(await res.text());
  if (!m) throw new AppError('DOWNLOAD_FAILED', 'Unexpected answer from downloads.rclone.org/version.txt');
  return m[0];
}

async function download(url: string, onProgress?: (done: number, total: number) => void): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new AppError('DOWNLOAD_FAILED', `Download failed (HTTP ${res.status}) for ${url}`);
  const total = Number(res.headers.get('content-length') ?? 0);
  const chunks: Uint8Array[] = [];
  let done = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
    done += chunk.length;
    onProgress?.(done, total);
  }
  return Buffer.concat(chunks);
}

/**
 * Download the official rclone build for this OS/arch into `binDir` (a per-user folder, no admin rights),
 * verifying the archive against the release SHA256SUMS before anything is unpacked.
 */
export async function installRclone(
  binDir: string,
  opts: { version?: string; onStatus?: (msg: string) => void; onProgress?: (done: number, total: number) => void } = {},
): Promise<{ path: string; version: string }> {
  const version = opts.version ?? (await latestVersion());
  const asset = assetFor(version);
  opts.onStatus?.(`Fetching checksums for rclone ${asset.version}`);
  const sumsRes = await fetch(asset.sumsUrl);
  if (!sumsRes.ok) throw new AppError('DOWNLOAD_FAILED', `Could not download SHA256SUMS (HTTP ${sumsRes.status})`);
  const expected = findChecksum(await sumsRes.text(), asset.file);
  if (!expected) throw new AppError('CHECKSUM_MISMATCH', `No checksum published for ${asset.file}`);

  opts.onStatus?.(`Downloading ${asset.file}`);
  const zip = await download(asset.url, opts.onProgress);
  const actual = crypto.createHash('sha256').update(zip).digest('hex');
  if (actual !== expected) {
    throw new AppError(
      'CHECKSUM_MISMATCH',
      'The downloaded rclone archive failed checksum verification and was discarded',
      {
        detail: `expected ${expected}, got ${actual}`,
        hint: 'Try again later or download rclone manually from https://rclone.org/downloads/.',
      },
    );
  }
  opts.onStatus?.('Checksum verified, unpacking');

  const exeName = process.platform === 'win32' ? 'rclone.exe' : 'rclone';
  const entry = listZipEntries(zip).find((e) => path.posix.basename(e.name) === exeName);
  if (!entry) throw new AppError('DOWNLOAD_FAILED', `${exeName} not found inside ${asset.file}`);
  const binary = extractZipEntry(zip, entry);

  fs.mkdirSync(binDir, { recursive: true });
  const target = path.join(binDir, exeName);
  const tmp = `${target}.download`;
  fs.writeFileSync(tmp, binary, { mode: 0o755 });
  fs.renameSync(tmp, target);
  logger.info(`installed rclone ${asset.version} to ${target} (sha256 ${expected})`);
  return { path: target, version: asset.version };
}
