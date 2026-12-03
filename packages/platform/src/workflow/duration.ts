const UNIT_MS: Record<string, number> = {
  millisecond: 1,
  ms: 1,
  second: 1000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
};

/**
 * Reads a Workflows duration: a number of milliseconds, or text such as
 * "30 seconds", "1 minute" or "2 hours".
 */
export function durationMs(value: string | number): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid duration: ${value}`);
    return value;
  }
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*$/i.exec(value);
  const word = match?.[2]?.toLowerCase();
  // "ms" is a unit of its own; "minutes" is "minute" plus a plural s.
  const factor = word ? (UNIT_MS[word] ?? UNIT_MS[word.replace(/s$/, "")]) : undefined;
  if (!match || factor === undefined) throw new Error(`Invalid duration: "${value}"`);
  return Number(match[1]) * factor;
}
