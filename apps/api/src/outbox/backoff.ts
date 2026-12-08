export function fullJitterMs(
  attempt: number,
  baseMs = 2_000,
  capMs = 600_000,
  rand: () => number = Math.random,
): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(rand() * ceiling);
}
