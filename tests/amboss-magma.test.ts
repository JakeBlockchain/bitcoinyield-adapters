import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import adapter from "../adapters/amboss-magma/index.js";
import { normalize } from "../src/core/pipeline/normalize.js";
import { applyBoundaries } from "../src/core/pipeline/boundaries.js";
import { spikeGuard } from "../src/core/pipeline/spikeGuard.js";
import { HttpStorage } from "../src/core/storage/http.js";

const now = new Date("2026-12-16T21:00:00Z");
function fixture(t: TestContext, sats = "44871707304") {
  t.mock.method(Date, "now", () => now.getTime());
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
const fetchRows = () => adapter.fetch({ env: {} });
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
  const storage = new HttpStorage({
    baseUrl: "https://example.invalid",
    adapterKey: "test",
    fetch: async (_, init) => {
      const sent = JSON.parse(init?.body as string).row;
      assert.equal(sent.tvlBtc, null);
      assert.equal(sent.tvlUsd, null);
      assert.equal(sent.rateType, "apy");
      return Response.json({});
    },
  });
  await storage.insert(adapter.slug, rows);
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
