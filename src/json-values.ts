/**
 * Narrowing helpers for untrusted JSON. Everything read from disk or the
 * network enters the program as `unknown` and passes through these - there
 * are no `as` casts at the data boundary.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
