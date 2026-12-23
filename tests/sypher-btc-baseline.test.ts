import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import sypher from "../adapters/sypher-capital-bitcoin-yield-fund/index.js";
import { primeBtc, resetPriceCache } from "../src/core/utils/prices.js";

let server: Server;
let baseUrl: string;
let cmsTvlUsd = 6_000_000;

before(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ratePercent: 6.24,
        tvlUsd: cmsTvlUsd,
        updatedAt: "2026-12-21T18:52:14.299Z",
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  resetPriceCache();
  server.close();
});

async function runAt(btcPrice: number) {
  primeBtc(btcPrice);
  const rows = await sypher.fetch({
    env: { API_URL: baseUrl, ADAPTER_KEY: "test-adapter-key" },
  });
  const row = rows[0];
  assert.ok(row);
  return row;
}

test("BTC stays fixed and USD follows the price", async () => {
  const start = await runAt(75_603);
  const later = await runAt(47_053);

  assert.ok(Math.abs(start.tvlBtc - 79.36193) < 0.0001);
  assert.equal(later.tvlBtc, start.tvlBtc);
  assert.ok(Math.abs((start.tvlUsd ?? 0) - 6_000_000) < 0.01);
  assert.ok(Math.abs((later.tvlUsd ?? 0) - 3_734_216.9) < 1);
});

test("fails loudly when the CMS TVL no longer matches the baseline", async () => {
  cmsTvlUsd = 8_000_000;
  await assert.rejects(() => runAt(50_000), /Update BASELINE/);
});
