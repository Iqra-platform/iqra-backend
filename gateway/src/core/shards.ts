export const shardNamePattern = /^(?:(?:epub-)?(?:library|positions|review|book-[A-Za-z0-9_-]+|sessions-\d{4}-\d{2})|reading-imports)\.json$/;
export const maxBatchWrites = 10;

export function isValidShardName(name: string): boolean {
  return name.length > 0 && name.length <= 255 && shardNamePattern.test(name);
}

/** Parses an HTTP revision header (`"42"`, `42`, `W/"42"`) into a non-negative safe integer. */
export function parseRevisionHeader(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  const match = /^(?:W\/)?"?([0-9]+)"?$/.exec(trimmed);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function formatEtag(rev: number): string {
  return `"${rev}"`;
}
