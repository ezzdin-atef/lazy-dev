import { z } from 'zod';
import { SavedConnections } from '#shared/storage/saved-connections.ts';

const savedServerSchema = z.object({ url: z.string().min(1) });
export type SavedServer = z.infer<typeof savedServerSchema>;

export const savedServers = (): SavedConnections<SavedServer> => new SavedConnections('pg-migrate', savedServerSchema);

/** --source and --target take a URL or the name of a saved connection. */
export function resolveServerUrl(urlOrName: string): string {
  return urlOrName.includes('://') ? urlOrName : savedServers().require(urlOrName).settings.url;
}
