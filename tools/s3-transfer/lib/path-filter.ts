/** `*` = within one folder, `**` = across folders ("db/**\/x" also matches "db/x"), `?` = one character. */
function globToRegex(glob: string): RegExp {
  const body = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0001')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0001/g, '(?:.*/)?')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${body}$`, 'i');
}

/** "logs/" = a folder, "*.gz" = a file name, "db/**\/*.sql" = a path, other text = any path containing it. */
export function pathMatcher(pattern: string): (path: string) => boolean {
  const text = pattern.trim().replace(/^\/+/, '').toLowerCase();
  if (text.endsWith('/')) return (path) => path.toLowerCase().startsWith(text);
  if (!/[*?]/.test(text)) return (path) => path.toLowerCase().includes(text);
  const regex = globToRegex(text);
  if (text.includes('/')) return (path) => regex.test(path);
  return (path) => regex.test(path.slice(path.lastIndexOf('/') + 1));
}

/** Without `include` every path counts. `exclude` always wins. */
export function pathFilter(include: string[] = [], exclude: string[] = []): (path: string) => boolean {
  const wanted = include.map(pathMatcher);
  const unwanted = exclude.map(pathMatcher);
  return (path) => (!wanted.length || wanted.some((m) => m(path))) && !unwanted.some((m) => m(path));
}
