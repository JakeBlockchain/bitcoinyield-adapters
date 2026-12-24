import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import adapter from "../adapters/amboss-magma/index.js";
import {
  activeLeasedSats,
  type DailyVolume,
  type OrderDetail,
} from "../adapters/amboss-magma/liquidity.js";
import { normalize } from "../src/core/pipeline/normalize.js";
import { runAdapter } from "../src/core/runAdapter.js";
import type { Adapter, MetricRow, Storage } from "../src/core/types.js";

const DAY = 86_400_000;
const day = (ago: number) =>
  new Date(Math.floor(Date.now() / DAY) * DAY - ago * DAY).toISOString();

interface Upstream {
  completedSize?: string;
  market?: unknown;
  leases?: unknown;
}

const MARKET = {
  market: {
    stats: {
      offer: { active_count: 80, available_size: { sats: "5876354535" } },
      sold: { total_channels: 8357, total_sold: { sats: "45382985980" } },
    },
  },
};

const LEASES = {
  getMarketMetrics: {
    order_details: [
      { date: day(2), size: "150000000", status: "ACTIVE", lnr: "0.05" },
      { date: day(2), size: "50000000", status: "FINISHED", lnr: "0.05" },
    ],
    volume: { historical: [{ created_at: day(2), amount: "200000000" }] },
  },
};

/** `null` for a source simulates that endpoint failing. */
function mockUpstream(t: TestContext, upstream: Upstream = {}) {
  const { completedSize = "178806810831" } = upstream;
  const market = upstream.market === undefined ? MARKET : upstream.market;
  const leases = upstream.leases === undefined ? LEASES : upstream.leases;
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (_: string, init: RequestInit) => {
    const { query } = JSON.parse(init.body as string) as { query: string };
    const reply = (data: unknown) =>
      data === null
        ? new Response("gone", { status: 404 })
        : Response.json({ data });
    if (query.includes("lnr_series"))
      return reply({
        getMarketMetrics: {
          lnr_series: Array.from({ length: 8 }, (_, i) => ({
            date: day(i),
            lnr: "0.05",
            lnr_cost: "0.05",
            lnr_yield: i === 0 ? "0" : "0.03",
          })),
        },
      });
    if (query.includes("order_details")) return reply(leases);
    if (query.includes("market {")) return reply(market);
    return reply({
      getAmbossStats: {
        magma_info: {
          stats: {
            completed_orders: 8417,
            completed_fees: "177468319.46",
            completed_size: completedSize,
            average_apr: "0.044",
            latest_apr: "0.049",
          },
        },
      },
    });
  });
}

async function fetchRow() {
  const [row] = await adapter.fetch({ env: {} });
  return row!;
}

test("cumulative rental volume never populates TVL", async (t) => {
  mockUpstream(t);
  const row = await fetchRow();
  assert.equal(row.tvlBtc, null);
  assert.equal(row.tvlUsd, undefined);
  assert.equal(row.metadata?.tvlVerified, false);
  assert.equal(row.metadata?.cumulativeRentalVolumeBtc, 453.8298598);
});

test("growing cumulative volume does not move TVL", async (t) => {
  mockUpstream(t, { completedSize: "999999999999" });
  const row = await fetchRow();
  assert.equal(row.tvlBtc, null);
  assert.equal(row.metadata?.completedSizeRaw, "999999999999");
});

test("market depth, active leases and sales stay distinct", async (t) => {
  mockUpstream(t);
  const { metadata } = await fetchRow();
  assert.equal(metadata?.availableMarketDepthBtc, 58.76354535);
  assert.equal(metadata?.activeLeasedCapacityBtc, 1.5);
  assert.equal(metadata?.cumulativeRentalVolumeBtc, 453.8298598);
});

test("the yield keeps updating when every side metric fails", async (t) => {
  mockUpstream(t, { market: null, leases: null });
  const row = await fetchRow();
  assert.equal(row.rate, 3);
  assert.equal(row.rateType, "apr");
  assert.equal(row.metadata?.availableMarketDepthBtc, null);
  assert.equal(row.metadata?.cumulativeRentalVolumeBtc, null);
  assert.equal(row.metadata?.activeLeasedCapacityBtc, null);
});

test("renamed upstream fields read as null, not zero", async (t) => {
  mockUpstream(t, {
    market: { market: { stats: { offer: {}, sold: { total: "1" } } } },
    leases: { getMarketMetrics: { orders: [] } },
  });
  const { metadata } = await fetchRow();
  assert.equal(metadata?.availableMarketDepthBtc, null);
  assert.equal(metadata?.cumulativeRentalVolumeBtc, null);
  assert.equal(metadata?.activeLeasedCapacityBtc, null);
});

test("null TVL survives the pipeline after a contaminated baseline", async (t) => {
  mockUpstream(t);
  const saved: MetricRow[] = [];
  const storage: Storage = {
    getLatest: async () => ({
      symbol: "BTC",
      tvlBtc: 1788,
      tvlUsd: 83_000_000,
      btcPrice: 47_000,
      rate: 3.1,
      rateType: "apr",
      timestamp: new Date(Date.now() - 3_600_000),
    }),
    insert: async (_, rows) => void saved.push(...rows),
    recordRun: async () => {},
  };
  const result = await runAdapter(adapter, { storage, btcPrice: 47_000 });
  assert.equal(result.dropped.length, 0);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.tvlBtc, null);
  assert.equal(saved[0]!.tvlUsd, null);
  assert.equal(saved[0]!.rate, 3);
});

test("only opted-in adapters may send null TVL, and never with a USD value", () => {
  const row = {
    symbol: "BTC",
    tvlBtc: null,
    rate: 3,
    rateType: "apr" as const,
  };
  const strict: Adapter = { ...adapter, allowNullTvl: undefined };
  assert.throws(() => normalize([row], strict, 1, new Date()), /tvlBtc/);
  assert.throws(
    () => normalize([{ ...row, tvlUsd: 5 }], adapter, 1, new Date()),
    /null tvlBtc/,
  );
});

// Real figures from 2026-12-11: one USDT order (8.5097 "BTC" of micro-dollars,
// worth 0.018 BTC) among BTC orders. BTC orders are merged into two here.
const MIXED: { orders: OrderDetail[]; volumes: DailyVolume[] } = {
  orders: [
    {
      date: "2026-12-11T00:51:00Z",
      size: "850973104",
      status: "ACTIVE",
      lnr: "0.0000284",
    },
    {
      date: "2026-12-11T09:00:00Z",
      size: "71585148",
      status: "ACTIVE",
      lnr: "0.05",
    },
    {
      date: "2026-12-11T10:00:00Z",
      size: "100000000",
      status: "FINISHED_EARLY",
      lnr: "0.05",
    },
  ],
  volumes: [{ created_at: "2026-12-11T00:00:00Z", amount: "173389826" }],
};
const SINCE = Date.parse("2026-01-01");

test("USDT leases are not counted as BTC", () => {
  assert.equal(activeLeasedSats(MIXED.orders, MIXED.volumes, SINCE), 71585148);
});

test("a day that does not reconcile yields null, not a partial sum", () => {
  const volume = (amount: string) => [
    { created_at: "2026-12-11T00:00:00Z", amount },
  ];
  // Orders exceed volume by an amount no BTC price explains.
  assert.equal(activeLeasedSats(MIXED.orders, volume("90000000"), SINCE), null);
  // Orders fall short of volume.
  assert.equal(
    activeLeasedSats(MIXED.orders, volume("2000000000"), SINCE),
    null,
  );
  assert.equal(activeLeasedSats(MIXED.orders, [], SINCE), null);
});

test("an unknown order status yields null", () => {
  const orders = MIXED.orders.map((o) => ({ ...o, status: "OPEN" }));
  assert.equal(activeLeasedSats(orders, MIXED.volumes, SINCE), null);
});
