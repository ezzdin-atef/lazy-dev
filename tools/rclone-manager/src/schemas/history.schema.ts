import { z } from 'zod';
import { directionSchema, transferSpecSchema } from './transfer.schema.js';

export const transferStatusSchema = z.enum(['success', 'failed', 'cancelled', 'partial']);
export type TransferStatus = z.infer<typeof transferStatusSchema>;

export const historyEntrySchema = z.object({
  id: z.string(),
  direction: directionSchema,
  remote: z.string(),
  source: z.string(),
  destination: z.string(),
  startedAt: z.string(),
  endedAt: z.string(),
  durationMs: z.number(),
  bytes: z.number(),
  files: z.number().default(0),
  avgSpeed: z.number(),
  status: transferStatusSchema,
  error: z.string().optional(),
  profile: z.string().optional(),
  /** Everything needed to repeat the transfer. Contains no credentials. */
  spec: transferSpecSchema,
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

export const historyFileSchema = z.object({
  version: z.literal(1).default(1),
  entries: z.array(historyEntrySchema).default([]),
});

export const profileSchema = z.object({
  id: z.string(),
  name: z.string().trim().min(1).max(80),
  spec: transferSpecSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  lastRunAt: z.string().optional(),
});
export type Profile = z.infer<typeof profileSchema>;

export const profilesFileSchema = z.object({
  version: z.literal(1).default(1),
  profiles: z.array(profileSchema).default([]),
});
