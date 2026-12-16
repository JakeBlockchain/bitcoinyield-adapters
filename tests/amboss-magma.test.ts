import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import adapter from "../adapters/amboss-magma/index.js";
import { normalize } from "../src/core/pipeline/normalize.js";
import { applyBoundaries } from "../src/core/pipeline/boundaries.js";
import { spikeGuard } from "../src/core/pipeline/spikeGuard.js";
import { runAdapter } from "../src/core/runAdapter.js";
import { HttpStorage } from "../src/core/storage/http.js";

const now = new Date("2026-12-16T21:00:00Z");
function fixture(t: TestContext, sats = "44871707304") {
  t.mock.method(Date, "now", () => now.getTime() + 86_400_000);
  const series = Array.from({ length: 32 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 11, 16 - i)).toISOString(),
    lnr_yield:
      i === 0 || i === 31 ? "0.99" : i === 1 ? "-0.01" : i === 2 ? "0" : "0.03",
  }));
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    if (String(url) === "https://magma.amboss.tech/graphql") {
      return Response.json({
        data: {
          market: {
            stats: { sold: { total_channels: 8256, total_sold: { sats } } },
          },
        },
      });
    }
    assert.equal(String(url), "https://amboss.space/graphql");
    assert.equal(body.variables.from, "2026-11-15");
    assert.doesNotMatch(body.query, /completed_size/);
    return Response.json({
      data: { getMarketMetrics: { lnr_series: series } },
    });
  });
  return series;
}
const fetchRows = () => adapter.fetch({ env: {}, nowMs: now.getTime() });

test("a retry after midnight uses the scheduled UTC window", async (t) => {
  fixture(t);
  const result = await runAdapter(adapter, {
    now,
    dryRun: true,
    btcPrice: 100000,
  });
  const row = result.inserted[0]!;
  assert.equal(row.timestamp.getTime(), now.getTime());
  assert.equal(row.metadata?.rateKind, "benchmark");
  assert.equal(row.metadata?.lnrWindowStart, "2026-11-16T00:00:00.000Z");
  assert.equal(row.metadata?.lnrWindowEnd, "2026-12-15T00:00:00.000Z");
});

test("Magma separates cumulative sales, excludes partial dates and retains signed seller yields", async (t) => {
  fixture(t);
  const raw = await fetchRows();
  const rows = normalize(raw, adapter, 100000, now);
  const row = rows[0]!;
  assert.equal(row.tvlBtc, null);
  assert.equal(row.tvlUsd, null);
  assert.equal(row.rateType, "apy");
  assert.ok(Math.abs(row.rate - 83 / 29) < 1e-10);
  assert.equal(row.metadata?.lnrWindowEntries, 29);
  assert.deepEqual(row.metadata?.magmaSold, {
    totalChannels: 8256,
    totalSoldSats: "44871707304",
  });
  assert.equal(row.metadata?.completedOrders, undefined);
  assert.throws(
    () =>
      normalize(raw, { ...adapter, tvlUnavailable: undefined }, 100000, now),
    /positive/,
  );
  assert.throws(
    () =>
      normalize([{ ...raw[0]!, tvlBtc: 1752.5959512 }], adapter, 100000, now),
    /null TVL/,
  );
  const notify = {
    async spike() {},
    async boundary() {},
    async regression() {},
    async staleness() {},
  };
  assert.equal(
    (await applyBoundaries(rows, adapter.slug, notify)).kept.length,
    1,
  );
  assert.equal(
    (await spikeGuard(rows, { ...row, tvlBtc: 1752.59 }, adapter.slug, notify))
      .kept.length,
    1,
  );
  assert.equal(
    (await spikeGuard(rows, { ...row, rate: 0.1 }, adapter.slug, notify))
      .dropped.length,
    1,
  );
  let saved: unknown;
  const storage = new HttpStorage({
    baseUrl: "https://example.invalid",
    adapterKey: "test",
    fetch: async (_, init) => {
      if (init?.method === "GET") return Response.json({ row: saved });
      const sent = JSON.parse(init?.body as string).row;
      saved = sent;
      assert.equal(sent.tvlBtc, null);
      assert.equal(sent.tvlUsd, null);
      assert.equal(sent.rateType, "apy");
      return Response.json({});
    },
  });
  await storage.insert(adapter.slug, rows);
  const latest = await storage.getLatest(adapter.slug);
  assert.equal(latest?.tvlBtc, null);
  assert.equal(latest?.tvlUsd, null);
  assert.equal(latest?.rateType, "apy");
});

test("a genuine signed mean of zero survives, an empty series fails", async (t) => {
  const series = fixture(t);
  for (const [i, day] of series.entries())
    day.lnr_yield = i % 2 ? "0.01" : "-0.01";
  const rows = normalize(await fetchRows(), adapter, 100000, now);
  assert.equal(rows[0]?.rate, 0);
  for (const day of series) day.lnr_yield = "0";
  await assert.rejects(fetchRows(), /Insufficient/);
});

test("missing sales stay null, duplicate or stale dates fail", async (t) => {
  const series = fixture(t, "");
  assert.equal((await fetchRows())[0]?.metadata?.magmaSold, null);
  series.push(series[4]!);
  await assert.rejects(fetchRows(), /Duplicate/);
  series.pop();
  series.splice(1, 2);
  await assert.rejects(fetchRows(), /Insufficient/);
});
