/**
 * Amboss Magma adapter — Lightning Network liquidity rentals.
 *
 * TVL is null. Magma publishes no documented figure for BTC currently leased,
 * and the numbers it does publish measure other things:
 *   - completed_size: lifetime total of completed orders. The same BTC counts
 *     again on every lease, it never falls when channels close, and since
 *     2026-04-23 it also adds USDT orders' micro-dollars as if they were sats.
 *   - market depth: unsold offers (total minus locked), not deployed capital.
 *   - liquidity sold: lifetime sales, in BTC.
 * They are kept in metadata under their own names. activeLeasedCapacityBtc is
 * our reconciled estimate of live leases; it stays out of TVL until Amboss
 * documents the status it depends on. See ./liquidity.ts.
 *
 * APR is the mean of the last 7 finalized daily lnr_yield values (the
 * site-wide 7D APR standard; single days swing 10x+). The current-day entry
 * can be unfinalized (lnr_yield = 0), so zero entries are skipped.
 */

import { defineAdapter, http, math, parseNumber } from "@bitcoinyield/adapters";
import {
  activeLeasedSats,
  satsToBtc,
  toSats,
  type DailyVolume,
  type OrderDetail,
} from "./liquidity.js";

const AMBOSS_API = "https://amboss.space/graphql";
const MARKET_API = "https://magma.amboss.tech/graphql";
const APR_WINDOW_DAYS = 7;
// Tolerate a missed day or two in the series, not a mostly-empty window.
const MIN_WINDOW_ENTRIES = 5;

// Longest lease sold is 52,560 blocks (one year); leave room for slow blocks.
const LEASE_LOOKBACK_DAYS = 400;

const TVL_METHODOLOGY =
  "Unavailable: Amboss does not publish a documented figure for BTC in active " +
  "Magma leases. Cumulative sales and open offers are not TVL.";

const HEADERS = {
  "amboss-client": "amboss-space",
  "apollographql-client-name": "space-prod",
  "apollographql-client-version": "1.0.0",
};

const MAGMA_QUERY = `query GetAmbossStats {
  getAmbossStats {
    magma_info {
      stats {
        completed_orders completed_fees completed_size average_apr latest_apr
      }
    }
  }
}`;

const MARKET_QUERY = `query MagmaMarketStats {
  market {
    stats {
      offer { active_count available_size { sats } }
      sold { total_channels total_sold { sats } }
    }
  }
}`;

const LEASES_QUERY = `query GetMagmaLeases($from: String!) {
  getMarketMetrics {
    order_details(from: $from) { date size status lnr }
    volume { historical(from: $from, period: DAILY) { created_at amount } }
  }
}`;

const LNR_QUERY = `query GetMarketMetrics($from: String!) {
  getMarketMetrics {
    lnr_series(from: $from, period: DAILY) { date lnr lnr_cost lnr_yield }
  }
}`;

interface MagmaData {
  getAmbossStats?: {
    magma_info?: {
      stats?: {
        completed_orders: number;
        completed_fees: string;
        completed_size: string;
        average_apr: string;
        latest_apr: string;
      };
    };
  };
}

interface MarketData {
  market?: {
    stats?: {
      offer?: { active_count?: number; available_size?: { sats?: string } };
      sold?: { total_channels?: number; total_sold?: { sats?: string } };
    };
  };
}

interface LeasesData {
  getMarketMetrics?: {
    order_details?: OrderDetail[];
    volume?: { historical?: DailyVolume[] };
  };
}

interface LnrData {
  getMarketMetrics?: {
    lnr_series?: Array<{
      date: string;
      lnr: string;
      lnr_cost: string;
      lnr_yield: string;
    }>;
  };
}

/**
 * Side metrics must never cost us the yield reading, so a failure becomes
 * null (logged), not a thrown run and not a zero.
 */
async function optional<T>(name: string, load: Promise<T>): Promise<T | null> {
  try {
    return await load;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[amboss-magma] ${name} unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

function daysAgo(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

export default defineAdapter({
  slug: "amboss-magma",
  name: "Amboss Magma",
  url: "https://amboss.space/magma",
  category: "lp",
  custody: "self",
  allowNullTvl: true,

  async fetch() {
    // One spare day so an unfinalized "today" can't leave the window short.
    const from = daysAgo(APR_WINDOW_DAYS + 1);
    const leasesFrom = daysAgo(LEASE_LOOKBACK_DAYS);

    const [lnrData, magmaData, marketData, leasesData] = await Promise.all([
      http.graphql<LnrData>(
        AMBOSS_API,
        LNR_QUERY,
        { from },
        { headers: HEADERS },
      ),
      optional(
        "order stats",
        http.graphql<MagmaData>(
          AMBOSS_API,
          MAGMA_QUERY,
          {},
          { headers: HEADERS },
        ),
      ),
      optional(
        "market stats",
        http.graphql<MarketData>(MARKET_API, MARKET_QUERY),
      ),
      optional(
        "lease records",
        http.graphql<LeasesData>(
          AMBOSS_API,
          LEASES_QUERY,
          { from: leasesFrom },
          { headers: HEADERS, timeout: 20_000, retries: 1 },
        ),
      ),
    ]);

    const series = lnrData.getMarketMetrics?.lnr_series;
    if (!series || series.length === 0)
      throw new Error("Amboss Magma: no LNR series");

    // Skip unfinalized entries, then pick by date rather than assuming the
    // series' sort order.
    const window = series
      .filter((e) => parseNumber(e.lnr_yield, 0) > 0)
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, APR_WINDOW_DAYS);
    if (window.length < MIN_WINDOW_ENTRIES) {
      throw new Error(
        `Amboss Magma: only ${window.length} finalized lnr_yield entries in the ` +
          `last ${APR_WINDOW_DAYS + 1} days (need ${MIN_WINDOW_ENTRIES})`,
      );
    }
    const meanYield = math.div(
      math.add(...window.map((e) => parseNumber(e.lnr_yield, 0))),
      window.length,
    );

    const stats = magmaData?.getAmbossStats?.magma_info?.stats;
    const market = marketData?.market?.stats;
    const leases = leasesData?.getMarketMetrics;
    const activeSats = activeLeasedSats(
      leases?.order_details ?? [],
      leases?.volume?.historical ?? [],
      Date.parse(leasesFrom),
    );

    return [
      {
        symbol: "BTC",
        tvlBtc: null,
        rate: math.toPercent(meanYield),
        rateType: "apr",
        metadata: {
          tvlVerified: false,
          tvlSource: null,
          tvlMethodology: TVL_METHODOLOGY,
          // Lifetime BTC sold on the marketplace. Not a balance.
          cumulativeRentalVolumeBtc: satsToBtc(
            toSats(market?.sold?.total_sold?.sats),
          ),
          cumulativeChannelsSold: market?.sold?.total_channels ?? null,
          // Unsold offers: capital waiting for a buyer.
          availableMarketDepthBtc: satsToBtc(
            toSats(market?.offer?.available_size?.sats),
          ),
          activeOffers: market?.offer?.active_count ?? null,
          // Estimate: BTC orders Amboss still monitors as ACTIVE.
          activeLeasedCapacityBtc: satsToBtc(activeSats),
          activeLeasedCapacityBasis: "estimate-reconciled-to-daily-volume",
          completedOrders: stats?.completed_orders ?? null,
          completedFees: stats?.completed_fees ?? null,
          // Mixes sats with USDT micro-dollars, so it carries no BTC unit.
          completedSizeRaw: stats?.completed_size ?? null,
          averageApr: stats?.average_apr ?? null,
          magmaLatestApr: stats?.latest_apr ?? null,
          lnrYield7dMean: meanYield,
          lnrWindowEntries: window.length,
          lnrWindowStart: window.at(-1)?.date,
          lnrWindowEnd: window[0]?.date,
        },
      },
    ];
  },
});
