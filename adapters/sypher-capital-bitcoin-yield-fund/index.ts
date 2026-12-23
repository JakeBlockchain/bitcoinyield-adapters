/**
 * Sypher Capital — institutional fund, no public API. Rate/TVL are maintained
 * in the main app's CMS from monthly reports: edit there, no deploy.
 */

import {
  cms,
  defineAdapter,
  math,
  prices,
  requirePositive,
} from "@bitcoinyield/adapters";

// Must equal the CMS yieldProducts slug AND the main app's protocol key —
// renaming breaks the metrics lookup, history continuity, and the CMS read.
const SLUG = "sypher-capital-bitcoin-yield-fund";

// The fund holds BTC, but Sypher has only given us a USD figure. Convert it at
// the BTC price from when we first recorded it (2026-04-21T19:00Z), so BTC
// stays fixed and USD follows the market. Dividing by today's price instead
// showed BTC inflows whenever the price fell. For a new CMS figure, update
// both numbers.
const BASELINE = { tvlUsd: 6_000_000, btcPrice: 75_603 };

export default defineAdapter({
  slug: SLUG,
  name: "Sypher Capital",
  url: "https://syphercapital.com",
  category: "yield-bearing",
  custody: "custodial",
  requires: { secrets: ["API_URL", "ADAPTER_KEY"] },

  async fetch(ctx) {
    const manual = await cms.getManualMetrics(ctx, SLUG);
    const rate = requirePositive(manual.ratePercent, "cms.ratePercent");
    const reportedTvlUsd = requirePositive(manual.tvlUsd, "cms.tvlUsd");
    if (reportedTvlUsd !== BASELINE.tvlUsd) {
      throw new Error(
        `Sypher CMS TVL is ${reportedTvlUsd}, but BASELINE is for ` +
          `${BASELINE.tvlUsd}. Update BASELINE with the new figure and the ` +
          `BTC price on its report date.`,
      );
    }
    const tvlBtc = math.div(reportedTvlUsd, BASELINE.btcPrice);
    const tvlUsd = math.mul(tvlBtc, await prices.getBtc());

    return [
      {
        symbol: "BTC",
        tvlBtc,
        tvlUsd,
        rate,
        // Label is the adapter's call, not the CMS's. Flip this if the fund
        // starts quoting a compounded (APY) figure.
        rateType: "apr",
        metadata: {
          source: "cms",
          sourceDetail: "monthly-report",
          cmsUpdatedAt: manual.updatedAt,
          tvlEstimated: true,
          reportedTvlUsd,
          baselineBtcPrice: BASELINE.btcPrice,
        },
      },
    ];
  },
});
