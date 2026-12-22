/**
 * API-equivalent pricing. The aggregator depends on the CostModel interface,
 * not on this table, so alternative pricing (or a no-op model for tests) can
 * be injected without touching aggregation.
 */

import { usd } from "./brands.ts";
import type { Usd } from "./brands.ts";
import type { UsageEvent } from "./types.ts";

export interface CostModel {
  /** API-equivalent cost of one message, or null when the model is unpriced. */
  costOf(event: UsageEvent): Usd | null;
  /** Cost of the same message if nothing had been cached (all reads/writes at full input price). */
  uncachedCostOf(event: UsageEvent): Usd | null;
}

interface ModelPrice {
  readonly match: string;
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
}

// USD per million tokens, matched by substring against the model id, first
// hit wins. Cache multipliers vs input price: read 0.1x, 5-minute write
// 1.25x, 1-hour write 2x.
const PRICING: readonly ModelPrice[] = [
  { match: "fable-5", inputPerMTok: 10.0, outputPerMTok: 50.0 },
  { match: "mythos-5", inputPerMTok: 10.0, outputPerMTok: 50.0 },
  { match: "opus-4-8", inputPerMTok: 5.0, outputPerMTok: 25.0 },
  { match: "opus-4-7", inputPerMTok: 5.0, outputPerMTok: 25.0 },
  { match: "opus-4-6", inputPerMTok: 5.0, outputPerMTok: 25.0 },
  { match: "opus-4-5", inputPerMTok: 5.0, outputPerMTok: 25.0 },
  { match: "opus-4-1", inputPerMTok: 15.0, outputPerMTok: 75.0 },
  { match: "opus-4", inputPerMTok: 15.0, outputPerMTok: 75.0 },
  { match: "3-opus", inputPerMTok: 15.0, outputPerMTok: 75.0 },
  { match: "sonnet-5", inputPerMTok: 3.0, outputPerMTok: 15.0 },
  { match: "sonnet-4", inputPerMTok: 3.0, outputPerMTok: 15.0 },
  { match: "3-7-sonnet", inputPerMTok: 3.0, outputPerMTok: 15.0 },
  { match: "3-5-sonnet", inputPerMTok: 3.0, outputPerMTok: 15.0 },
  { match: "haiku-4-5", inputPerMTok: 1.0, outputPerMTok: 5.0 },
  { match: "3-5-haiku", inputPerMTok: 0.8, outputPerMTok: 4.0 },
  { match: "3-haiku", inputPerMTok: 0.25, outputPerMTok: 1.25 },
];

const CACHE_READ_MULT = 0.1;
const CACHE_WRITE_5M_MULT = 1.25;
const CACHE_WRITE_1H_MULT = 2.0;

function findPrice(model: string): ModelPrice | undefined {
  return PRICING.find((p) => model.includes(p.match));
}

export const standardApiPricing: CostModel = {
  costOf(event: UsageEvent): Usd | null {
    const price = findPrice(event.model);
    if (price === undefined) return null;
    return usd(
      (event.input * price.inputPerMTok +
        event.output * price.outputPerMTok +
        event.cacheRead * price.inputPerMTok * CACHE_READ_MULT +
        event.cacheWrite5m * price.inputPerMTok * CACHE_WRITE_5M_MULT +
        event.cacheWrite1h * price.inputPerMTok * CACHE_WRITE_1H_MULT) /
        1_000_000,
    );
  },
  uncachedCostOf(event: UsageEvent): Usd | null {
    const price = findPrice(event.model);
    if (price === undefined) return null;
    return usd(
      ((event.input + event.cacheRead + event.cacheWrite) * price.inputPerMTok +
        event.output * price.outputPerMTok) /
        1_000_000,
    );
  },
};
