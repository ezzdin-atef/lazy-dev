import type { Preset } from '../schemas/transfer.schema.ts';

export const CUSTOM_PRESET = 'Custom';

/** Starting points, not guarantees: the best values depend on the server, disk and network. */
export const BUILT_IN_PRESETS: readonly Preset[] = [
  {
    name: 'Standard',
    streams: 1,
    transfers: 4,
    description: 'Gentle on the server. Good default for many small files.',
  },
  { name: 'Fast', streams: 4, transfers: 4, description: 'Splits large files into 4 parallel streams.' },
  { name: 'High Performance', streams: 8, transfers: 8, description: 'More parallelism for fast links and big files.' },
  {
    name: 'Maximum Performance',
    streams: 16,
    transfers: 8,
    description: 'Very aggressive. Can overload small servers or trip rate limits.',
  },
];

export function allPresets(custom: readonly Preset[]): Preset[] {
  const builtInNames = new Set(BUILT_IN_PRESETS.map((p) => p.name.toLowerCase()));
  return [...BUILT_IN_PRESETS, ...custom.filter((p) => !builtInNames.has(p.name.toLowerCase()))];
}

export function findPreset(name: string, custom: readonly Preset[]): Preset | undefined {
  const lower = name.toLowerCase();
  return allPresets(custom).find((p) => p.name.toLowerCase() === lower);
}

export function isBuiltInPreset(name: string): boolean {
  return BUILT_IN_PRESETS.some((p) => p.name.toLowerCase() === name.toLowerCase());
}

export const LOAD_WARNING =
  'Presets are starting points, not guaranteed speeds. More streams and transfers add load on the server and network, ' +
  'and can be slower on high-latency links or small servers. Use "Test connection > Benchmark" to measure.';
