/**
 * Parses a positive integer environment variable, falling back to `fallback`
 * when unset, empty, non-finite, or below `min` (default 1).
 */
export function getPositiveIntEnv(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= min ? Math.floor(parsed) : fallback;
}
