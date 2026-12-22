/**
 * Branded (nominal) number types - TypeScript's nearest approximation to
 * dependent typing. A TokenCount and a Usd are both plain numbers at runtime,
 * but the phantom brand makes them mutually unassignable, so a token count
 * can never silently flow into a money calculation (or vice versa). The only
 * sanctioned casts live in the constructor functions below.
 */

declare const brandSymbol: unique symbol;

export type Brand<T, Name extends string> = T & { readonly [brandSymbol]: Name };

export type TokenCount = Brand<number, "TokenCount">;
export type Usd = Brand<number, "Usd">;
export type Percent = Brand<number, "Percent">;

export const tokenCount = (value: number): TokenCount => value as TokenCount;
export const usd = (value: number): Usd => value as Usd;
export const percent = (value: number): Percent => value as Percent;

/** Add two same-branded quantities without losing the brand. */
export const add = <B extends number>(a: B, b: B): B =>
  ((a as number) + (b as number)) as B;

/** A calendar day in local time, e.g. "2026-07-09". */
export type IsoDay = `${number}-${number}-${number}`;

export function isoDay(date: Date): IsoDay {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}` as IsoDay;
}
