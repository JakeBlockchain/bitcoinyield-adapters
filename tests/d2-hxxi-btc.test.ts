import assert from "node:assert/strict";
import { test } from "node:test";
import type { PublicClient } from "viem";
import { adapters, runAdapter } from "../src/index.js";
import { readHxxi } from "../adapters/d2-hxxi-btc/index.js";

const adapter = adapters["d2-hxxi-btc"]!;
const NOW = 1_797_464_523n; // 2026-12-16
const HEIGHT = 54_094_136n;
const at = (iso: string) => BigInt(Date.parse(`${iso}Z`) / 1000);

// The vault's real rounds 17-20 and the share price each one started at.
const ROUNDS: Record<string, { start: bigint; end: bigint; price: bigint }> = {
  17: {
    start: at("2026-06-15T02:00"),
    end: at("2026-08-04T00:25"),
    price: 105_660_539n,
  },
  18: {
    start: at("2026-08-06T08:00"),
    end: at("2026-09-25T10:43"),
    price: 106_078_210n,
  },
  19: {
    start: at("2026-09-28T08:00"),
    end: at("2026-10-23T23:33"),
    price: 104_145_255n,
  },
  20: {
    start: at("2026-10-27T00:25"),
    end: at("2027-01-15T08:00"),
    price: 106_021_429n,
  },
};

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
  epoch: bigint;
  custodied: boolean;
};

interface Options {
  now?: bigint;
  rounds?: typeof ROUNDS;
  change?: (sample: Sample, historical: boolean) => void;
}

/** One block per second. The price at a block is its round's start price. */
function fixture({ now = NOW, rounds = ROUNDS, change }: Options = {}) {
  const head = HEIGHT - (NOW - now);
  const timeOf = (n: bigint) => NOW - (HEIGHT - n);
  return {
    async getBlock({ blockNumber = head }: { blockNumber?: bigint }) {
      return { number: blockNumber, timestamp: timeOf(blockNumber) };
    },
    async multicall(args: {
      blockNumber: bigint;
      allowFailure: boolean;
      batchSize: number;
      contracts: { functionName: string; args?: bigint[] }[];
    }) {
      assert.equal(args.allowFailure, false);
      assert.equal(args.batchSize, 0);
      if (args.contracts[0]?.functionName === "epochs") {
        assert.equal(args.blockNumber, head);
        return args.contracts.map((c) => {
          const round = rounds[String(c.args![0])];
          return round
            ? [round.start - 1n, round.start, round.end]
            : [0n, 0n, 0n];
        });
      }
      assert.equal(args.contracts[0]?.functionName, "getBlockNumber");
      const call = args.contracts.find(
        (c) => c.functionName === "convertToAssets",
      );
      assert.deepEqual(call?.args, [100_000_000n]);

      const timestamp = timeOf(args.blockNumber);
      // The block search may land up to 10 minutes before a round starts.
      const [id, round] = Object.entries(rounds)
        .filter(([, r]) => r.start <= timestamp + 600n)
        .at(-1)!;
      const supply = 99_999_999n;
      const s: Sample = {
        height: args.blockNumber,
        timestamp,
        chain: 999n,
        asset: "0x9fdbda0a5e284c32744d2f17ee5c74b284993463",
        assetDecimals: 8,
        shareDecimals: 8,
        assets: round.price - 1n,
        supply,
        price: round.price,
        epoch: BigInt(id),
        custodied: true,
      };
      change?.(s, args.blockNumber !== head);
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
        s.epoch,
        s.custodied,
        2_500_000_000n,
      ];
    },
  } as unknown as PublicClient;
}

const read = (options: Options = {}) =>
  readHxxi(fixture(options), Number(options.now ?? NOW) * 1000);

const near = (actual: number, expected: number, tolerance = 0.01) =>
  assert.ok(
    Math.abs(actual - expected) < tolerance,
    `${actual} vs ${expected}`,
  );

test("D2: a round in progress reports the last completed rounds", async () => {
  const client = fixture({
    change: (s, past) => {
      if (past) return;
      s.assets = 2_141_703_529n;
      s.supply = 2_020_066_637n;
    },
  });
  const result = await runAdapter(
    {
      ...adapter,
      fetch: async () => [await readHxxi(client, Number(NOW) * 1000)],
    },
    { dryRun: true, btcPrice: 50_000, now: new Date(Number(NOW) * 1000) },
  );
  assert.equal(result.status, "success");
  assert.equal(result.dropped.length, 0);
  assert.equal(result.inserted.length, 1);
  const [row] = result.inserted;
  assert.equal(row?.symbol, "uBTC");
  assert.equal(row.tvlBtc, 21.41703529);
  assert.equal(row.tvlUsd, 1_070_851.7645);
  assert.equal(row.rateType, "apy");
  // Rounds 18 (-1.8%) and 19 (+1.8%) net to a small loss over 82 days.
  near(row.rate, -0.239);
  near(row.metadata?.windowDays as number, 81.68);
  assert.equal(row.metadata?.firstRound, 18);
  assert.equal(row.metadata?.lastRound, 19);
  assert.equal(row.metadata?.sharePrice, 1.06021429);
  assert.equal(row.metadata?.custodied, true);
  assert.equal(row.metadata?.epoch, 20);
  assert.equal(row.metadata?.maxDepositsBtc, 25);
});

test("D2: the rate holds steady through a long round", async () => {
  const early = await read({ now: at("2026-10-28T00:00") });
  const late = await read({ now: at("2026-12-15T00:00") });
  near(early.rate, late.rate, 0.0001);
});

test("D2: a long round's gain is annualized over the whole round", async () => {
  // Round 20 returns 2% after 80 days: ~9%, not the ~27% of a 30d window.
  const row = await read({
    now: at("2027-01-15T12:00"),
    change: (s, past) => {
      if (past) return;
      s.custodied = false;
      s.price = 108_141_858n;
      s.assets = s.price - 1n;
    },
  });
  near(row.rate, 9.4);
  near(row.metadata?.windowDays as number, 80.48);
  assert.equal(row.metadata?.firstRound, 20);
  assert.equal(row.metadata?.lastRound, 20);
});

test("D2: an overdue round still in custody is not treated as settled", async () => {
  const row = await read({ now: at("2027-01-20T00:00") });
  assert.equal(row.metadata?.lastRound, 19);
  near(row.rate, -0.239);
});

test("D2: a settled loss shows while the next round takes deposits", async () => {
  const row = await read({
    now: at("2026-09-26T19:19"),
    change: (s, past) => {
      if (past) return;
      s.epoch = 19n;
      s.custodied = false;
      s.price = 104_145_255n;
      s.assets = s.price - 1n;
    },
  });
  near(row.rate, -12.23);
  assert.equal(row.metadata?.lastRound, 18);
});

test("D2: rounds that net to nothing are a real 0%", async () => {
  const flat = Object.fromEntries(
    Object.entries(ROUNDS).map(([id, r]) => [
      id,
      { ...r, price: 106_000_000n },
    ]),
  );
  const row = await read({ rounds: flat });
  assert.equal(row.rate, 0);
  assert.equal(row.metadata?.allowZeroRate, true);
});

test("D2: fails without 30 days of completed rounds", async () => {
  const { 20: only } = ROUNDS;
  await assert.rejects(read({ rounds: { 20: only! } }), /no completed rounds/);
});

test("D2: accepts ERC-4626 virtual shares and downward rounding", async () => {
  const row = await read({
    change: (s) => {
      s.supply = 100_000_000n;
      s.assets = 106_078_210n;
      s.price = 106_078_209n;
    },
  });
  assert.equal(row.metadata?.sharePrice, 1.06078209);
  assert.equal(row.tvlBtc, 1.0607821);
});

test("D2: missing history never becomes a zero return", async () => {
  await assert.rejects(
    read({
      change: (_, past) => {
        if (past) throw new Error("missing archive state");
      },
    }),
    /missing archive state/,
  );
});

test("D2: rejects a stale latest block", async () => {
  await assert.rejects(
    readHxxi(fixture(), Number(NOW) * 1000 + 3_600_000),
    /Stale/,
  );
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
    await assert.rejects(
      read({
        change: (s, past) => {
          if (past) Object.assign(s, { [field]: value });
        },
      }),
      expected,
    );
  });
}
