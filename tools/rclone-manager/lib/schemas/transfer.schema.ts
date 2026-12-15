import { z } from 'zod';
import { isBwLimit, isRcloneDuration, isRcloneSize } from '#shared/utils/format.ts';

const sizeString = z.string().trim().refine(isRcloneSize, { message: 'Use an rclone size like 64M, 256Mi or 1G' });
const durationString = z
  .string()
  .trim()
  .refine(isRcloneDuration, { message: 'Use an rclone duration like 10s, 1m30s or 5m' });

export const existingBehaviorSchema = z.enum(['different', 'skip', 'update', 'always']);
export type ExistingBehavior = z.infer<typeof existingBehaviorSchema>;

export const EXISTING_BEHAVIOR_LABELS: Record<ExistingBehavior, string> = {
  different: 'Replace if size or date differs (rclone default)',
  skip: 'Skip files that already exist',
  update: 'Replace only if the source is newer',
  always: 'Always replace (re-transfer everything)',
};

export const transferOptionsSchema = z.object({
  preset: z.string().min(1).default('Standard'),
  streams: z.number().int().min(1).max(64).default(1),
  transfers: z.number().int().min(1).max(64).default(4),
  checkers: z.number().int().min(1).max(128).default(8),
  multiThreadCutoff: sizeString.optional(),
  multiThreadChunkSize: sizeString.optional(),
  sftpConcurrency: z.number().int().min(1).max(256).optional(),
  sftpChunkSize: sizeString.optional(),
  nextcloudChunkSize: sizeString.optional(),
  bwlimit: z.string().trim().refine(isBwLimit, { message: 'Use a limit like 10M, off, or a timetable' }).optional(),
  retries: z.number().int().min(0).max(100).default(3),
  lowLevelRetries: z.number().int().min(0).max(1000).default(10),
  connectTimeout: durationString.optional(),
  timeout: durationString.optional(),
  include: z.array(z.string().min(1)).default([]),
  exclude: z.array(z.string().min(1)).default([]),
  existing: existingBehaviorSchema.default('different'),
  dryRun: z.boolean().default(false),
});
export type TransferOptions = z.infer<typeof transferOptionsSchema>;

export const directionSchema = z.enum(['upload', 'download']);
export type Direction = z.infer<typeof directionSchema>;

export const transferEntrySchema = z.object({
  name: z.string().min(1),
  isDir: z.boolean(),
});
export type TransferEntry = z.infer<typeof transferEntrySchema>;

/**
 * A fully described transfer.
 *  - upload:   sourceBase is a local directory, destination is a remote path
 *  - download: sourceBase is a remote path,     destination is a local directory
 * entries: names inside sourceBase to copy. Empty means "the contents of sourceBase".
 */
export const transferSpecSchema = z.object({
  direction: directionSchema,
  remote: z.string().min(1),
  sourceBase: z.string(),
  entries: z.array(transferEntrySchema).default([]),
  destination: z.string(),
  options: transferOptionsSchema,
});
export type TransferSpec = z.infer<typeof transferSpecSchema>;

export const presetSchema = z.object({
  name: z.string().trim().min(1).max(40),
  streams: z.number().int().min(1).max(64),
  transfers: z.number().int().min(1).max(64),
  checkers: z.number().int().min(1).max(128).optional(),
  description: z.string().optional(),
});
export type Preset = z.infer<typeof presetSchema>;
