import {
  defineAdapter,
  http,
  math,
  requireNumber,
} from "@bitcoinyield/adapters";

// https://docs.amboss.tech/magma/liner defines seller yield as APY.
// The daily index is capacity weighted. Our rolling mean weights days equally.
const DAY = 86_400_000;
const DAYS = 30;

interface Series {
  getMarketMetrics: {
    lnr_series: { date: string; lnr_yield: string | null }[];
  };
}

interface Sales {
  market: {
    stats: { sold: { total_channels: number; total_sold: { sats: string } } };
  };
}

// These counters have a different scope from legacy completed_orders/size.
// Neither cumulative sales nor offers measure live locked liquidity.
async function sales() {
  const data = await http.graphql<Sales>(
    "https://magma.amboss.tech/graphql",
    `query MagmaSales { market { stats { sold { total_channels total_sold { sats } } } } }`,
    {},
    { timeout: 5000, retries: 0 },
  );
  const { total_channels, total_sold } = data.market.stats.sold;
  if (
    !Number.isSafeInteger(total_channels) ||
    total_channels < 0 ||
    typeof total_sold.sats !== "string" ||
    !/^\d+$/.test(total_sold.sats)
  ) {
    throw new Error("Invalid Magma sales counters");
  }
  return { totalChannels: total_channels, totalSoldSats: total_sold.sats };
}

export default defineAdapter({
  slug: "amboss-magma",
  name: "Amboss Magma",
  url: "https://magma.amboss.tech/sell",
  category: "lp",
  custody: "self",
  tvlUnavailable: true,
  async fetch({ nowMs = Date.now() }) {
    const end = Math.floor(nowMs / DAY) * DAY;
    const start = end - DAYS * DAY;
    // The first API bucket can be partial even for a date-only request.
    const from = new Date(start - DAY).toISOString().slice(0, 10);
    // Optional metadata outages must not suppress a valid benchmark.
    const [data, sold] = await Promise.all([
      http.graphql<Series>(
        "https://amboss.space/graphql",
        `query GetMarketMetrics($from: String!) {
          getMarketMetrics { lnr_series(from: $from, period: DAILY) { date lnr_yield } }
        }`,
        { from },
        {
          headers: {
            "amboss-client": "amboss-space",
            "apollographql-client-name": "space-prod",
            "apollographql-client-version": "1.0.0",
          },
        },
      ),
      sales().catch(() => null),
    ]);
    const seen = new Set<number>();
    const observations: number[] = [];
    let latest = -Infinity;
    for (const entry of data.getMarketMetrics.lnr_series) {
      const day = Date.parse(entry.date);
      if (!Number.isFinite(day) || day % DAY !== 0)
        throw new Error("Invalid LINER date");
      if (day < start || day >= end) continue;
      if (seen.has(day)) throw new Error("Duplicate LINER date");
      seen.add(day);
      if (entry.lnr_yield == null) continue;
      const value = requireNumber(entry.lnr_yield, "lnr_yield");
      // Amboss also emits zero for days without priced observations.
      if (value === 0) continue;
      observations.push(value);
      latest = Math.max(latest, day);
    }
    // Allow two missing days, but never roll a stale series forward.
    if (observations.length < DAYS - 2 || latest < end - 2 * DAY)
      throw new Error("Insufficient recent LINER observations");
    const mean = math.div(math.add(...observations), observations.length);
    return [
      {
        symbol: "BTC",
        tvlBtc: null,
        rate: math.toPercent(mean),
        rateType: "apy",
        metadata: {
          // Only a fully validated set of nonzero observations can sum to zero.
          allowZeroRate: mean === 0,
          rateKind: "benchmark",
          rateSource:
            "Amboss LINER Yield, arithmetic mean of daily benchmark APYs",
          lnrYield30dMean: mean,
          lnrWindowEntries: observations.length,
          lnrLastObservation: new Date(latest).toISOString(),
          lnrWindowStart: new Date(start).toISOString(),
          lnrWindowEnd: new Date(end - DAY).toISOString(),
          magmaSold: sold,
        },
      },
    ];
  },
});
