import { z } from 'zod';
import { presetSchema, transferOptionsSchema } from './transfer.schema.js';

export const remoteMetaSchema = z.object({
  defaultDir: z.string().optional(),
  lastStatus: z.enum(['ok', 'failed']).optional(),
  lastChecked: z.string().optional(),
  lastError: z.string().optional(),
});
export type RemoteMeta = z.infer<typeof remoteMetaSchema>;

export const recentDestinationSchema = z.object({ remote: z.string(), path: z.string() });

export const settingsSchema = z.object({
  version: z.literal(1).default(1),
  rclonePath: z.string().optional(),
  rcloneConfigPath: z.string().optional(),
  defaultPreset: z.string().default('Standard'),
  defaultRemote: z.string().optional(),
  defaultLocalDir: z.string().optional(),
  showHidden: z.boolean().default(false),
  recent: z
    .object({
      sources: z.array(z.string()).default([]),
      localDestinations: z.array(z.string()).default([]),
      remotePaths: z.array(recentDestinationSchema).default([]),
    })
    .default({ sources: [], localDestinations: [], remotePaths: [] }),
  maxRecent: z.number().int().min(1).max(50).default(10),
  history: z
    .object({
      maxEntries: z.number().int().min(10).max(10000).default(500),
      maxDays: z.number().int().min(1).max(3650).default(90),
    })
    .default({ maxEntries: 500, maxDays: 90 }),
  logLevel: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  colors: z.enum(['auto', 'always', 'never']).default('auto'),
  confirmBeforeTransfer: z.boolean().default(true),
  transferDefaults: transferOptionsSchema.partial().default({}),
  customPresets: z.array(presetSchema).default([]),
  remoteMeta: z.record(z.string(), remoteMetaSchema).default({}),
});
export type Settings = z.infer<typeof settingsSchema>;
