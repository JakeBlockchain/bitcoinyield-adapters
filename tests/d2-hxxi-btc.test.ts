import assert from "node:assert/strict";
import { test } from "node:test";
import type { PublicClient } from "viem";
import { adapters, runAdapter } from "../src/index.js";
import { readHxxi } from "../adapters/d2-hxxi-btc/index.js";

const adapter = adapters["d2-hxxi-btc"]!;
const NOW = 1_797_464_523n;
const HEIGHT = 54_094_136n;
const DAY = 86_400n;
const NOW_MS = Number(NOW) * 1000;

// One header per second. Keep totalAssets and share price independent
// so a withdrawal or a deposit cannot masquerade as yield.
type Sample = {
  height: bigint;
  timestamp: bigint;
  chain: bigint;
  asset: string;
  assetDecimals: number;
  shareDecimals: number;
  assets: bigint;
  supply: bigint;
  price: bigint;
};

function fixture(change?: (sample: Sample, historical: boolean) => void) {
  return {
    async getBlock({ blockNumber = HEIGHT }: { blockNumber?: bigint }) {
      return { number: blockNumber, timestamp: NOW - (HEIGHT - blockNumber) };
    },
    async multicall(args: {
      blockNumber: bigint;
      allowFailure: boolean;
      batchSize: number;
      contracts: { functionName: string; args?: bigint[] }[];
    }) {
      assert.equal(args.allowFailure, false);
      assert.equal(args.batchSize, 0);
      const call = args.contracts.find(
        (c) => c.functionName === "convertToAssets",
      );
      assert.deepEqual(call?.args, [100_000_000n]);
      assert.equal(args.contracts[0]?.functionName, "getBlockNumber");
      const past = args.blockNumber !== HEIGHT;
      if (past) assert.equal(HEIGHT - args.blockNumber, 30n * DAY);
      const s = {
        height: args.blockNumber,
        timestamp: NOW - (HEIGHT - args.blockNumber),
        chain: 999n,
        asset: "0x9fdbda0a5e284c32744d2f17ee5c74b284993463",
        assetDecimals: 8,
        shareDecimals: 8,
        assets: 2_141_703_529n,
        supply: 2_020_066_637n,
        price: 106_021_429n,
      };
      change?.(s, past);
      return [
        s.height,
        s.timestamp,
        s.chain,
        s.asset,
        s.assetDecimals,
        s.shareDecimals,
        s.assets,
        s.supply,
        s.price,
        20n,
        [1792801500n, 1793060700n, 1800000000n],
        true,
        2500000000n,
      ];
    },
  } as unknown as PublicClient;
}

test("D2: a locked, flat epoch passes the real pipeline with deployed TVL", async () => {
  const result = await runAdapter(
    { ...adapter, fetch: async () => [await readHxxi(fixture(), NOW_MS)] },
    { dryRun: true, btcPrice: 50_000, now: new Date(NOW_MS) },
  );
  assert.equal(result.status, "success");
  assert.equal(result.dropped.length, 0);
  assert.equal(result.inserted.length, 1);
  const [row] = result.inserted;
  assert.equal(row?.symbol, "uBTC");
  assert.equal(row.tvlBtc, 21.41703529);
  assert.equal(row.tvlUsd, 1_070_851.7645);
  assert.equal(row.rateType, "apy");
  assert.equal(row.rate, 0);
  assert.equal(row.metadata?.allowZeroRate, true);
  assert.equal(row.metadata?.sharePrice, 1.06021429);
  assert.equal(row.metadata?.windowDays, 30);
  assert.equal(row.metadata?.custodied, true);
  assert.equal(row.metadata?.epoch, 20);
  assert.equal(row.metadata?.maxDepositsBtc, 25);
});

for (const [name, priorPrice, expected] of [
  ["loss after two settlements", 106_078_210n, -0.6493082767],
  ["gain after one settlement", 104_145_255n, 24.2631479],
] as const) {
  test(`D2: 30-day compounded ${name}`, async () => {
    const client = fixture((s, past) => {
      if (past) {
        s.price = priorPrice;
        s.supply = 99_999_999n;
        s.assets = priorPrice - 1n;
      }
    });
    const row = await readHxxi(client, NOW_MS);
    assert.ok(Math.abs(row.rate - expected) < 0.000001, String(row.rate));
    assert.equal(row.rateType, "apy");
    assert.equal(row.metadata?.allowZeroRate, undefined);
  });
}

test("D2: accepts ERC-4626 virtual shares and downward rounding", async () => {
  const client = fixture((s) => {
    s.supply = 100_000_000n;
    s.assets = 106_078_210n;
    s.price = 106_078_209n;
  });
  const row = await readHxxi(client, NOW_MS);
  assert.equal(row.metadata?.sharePrice, 1.06078209);
  assert.equal(row.tvlBtc, 1.0607821);
});

test("D2: missing history never becomes a zero return", async () => {
  const client = fixture((_, past) => {
    if (past) throw new Error("missing archive state");
  });
  await assert.rejects(readHxxi(client, NOW_MS), /missing archive state/);
});

test("D2: rejects a stale latest block", async () => {
  await assert.rejects(readHxxi(fixture(), NOW_MS + 3_600_000), /Stale/);
});

for (const [field, value, expected] of [
  ["height", HEIGHT, /archive state/],
  ["timestamp", NOW, /archive state/],
  ["chain", 1n, /chain/],
  ["asset", "0x0000000000000000000000000000000000000000", /asset/],
  ["assetDecimals", 18, /decimals/],
  ["shareDecimals", 18, /decimals/],
  ["assets", 0n, /Invalid hXXI/],
  ["supply", 0n, /Invalid hXXI/],
  ["price", 0n, /Invalid hXXI/],
  ["price", 106_021_430n, /Invalid hXXI/],
] as const) {
  test(`D2: rejects invalid baseline ${field} = ${value}`, async () => {
    const client = fixture((s, past) => {
      if (past) Object.assign(s, { [field]: value });
    });
    await assert.rejects(readHxxi(client, NOW_MS), expected);
  });
}
