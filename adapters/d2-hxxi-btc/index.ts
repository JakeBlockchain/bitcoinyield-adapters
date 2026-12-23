/**
 * D2 Finance hXXI BTC adapter (HyperEVM).
 *
 * TVL: `totalAssets()`, the deployed amount while funds are in custody.
 * APY: uBTC share-price growth over the last completed rounds spanning at
 *      least 30 days, compounded. Open trades are not included.
 */
import type { PublicClient } from "viem";
import { hyperEvm } from "viem/chains";
import {
  defineAdapter,
  getEvmClient,
  math,
  requirePositive,
  type AdapterResult,
} from "@bitcoinyield/adapters";
import {
  completedRounds,
  DECIMALS,
  readRounds,
  snapshot,
  snapshotAtStart,
  UBTC,
  VAULT,
} from "./vault.js";

export async function readHxxi(
  client: PublicClient,
  nowMs = Date.now(),
): Promise<AdapterResult> {
  const head = await client.getBlock({ blockTag: "latest" });
  const age = BigInt(Math.floor(nowMs / 1000)) - head.timestamp;
  if (age > 900n || age < -60n)
    throw new Error("Stale or future HyperEVM head");

  const latest = await snapshot(client, head);
  const rounds = await readRounds(client, latest);
  const { from, to, last } = completedRounds(rounds, latest);
  const [before, after] = await Promise.all([
    snapshotAtStart(client, from, latest),
    to ? snapshotAtStart(client, to, latest) : latest,
  ]);

  const windowDays =
    Number(after.block.timestamp - before.block.timestamp) / 86_400;
  const growth = math.div(after.price, before.price);
  return {
    symbol: "uBTC",
    tvlBtc: requirePositive(
      math.fromUnits(latest.assets, DECIMALS),
      "hXXI totalAssets",
    ),
    rate: (Math.pow(growth, 365 / windowDays) - 1) * 100,
    rateType: "apy",
    metadata: {
      chainId: hyperEvm.id,
      vaultAddress: VAULT,
      assetAddress: UBTC,
      rateSource: "onchain-completed-rounds-share-price-apy",
      windowDays,
      firstRound: Number(from.id),
      lastRound: Number(last),
      windowStart: Number(before.block.timestamp),
      windowEnd: Number(after.block.timestamp),
      startSharePrice: math.fromUnits(before.price, DECIMALS),
      endSharePrice: math.fromUnits(after.price, DECIMALS),
      sharePrice: math.fromUnits(latest.price, DECIMALS),
      blockNumber: Number(head.number),
      epoch: Number(latest.epoch),
      epochEnd: Number(rounds.at(-1)!.end),
      custodied: latest.custodied,
      maxDepositsBtc: math.fromUnits(latest.cap, DECIMALS),
      // Rounds that net out to exactly nothing. Never set on a failed read.
      ...(before.price === after.price && { allowZeroRate: true }),
    },
  };
}

export default defineAdapter({
  slug: "d2-hxxi-btc",
  name: "D2 Finance hXXI BTC",
  url: `https://d2.finance/strategies/999/${VAULT}`,
  category: "yield-bearing",
  custody: "custodial",
  requires: { rpc: ["hyperevm"] },
  async fetch() {
    const client = getEvmClient({
      id: hyperEvm.id,
      name: hyperEvm.name,
      nativeCurrency: hyperEvm.nativeCurrency,
      rpcEnv: "BITCOINYIELD_RPC_HYPEREVM",
      fallbackRpcs: [
        "https://hyperliquid.drpc.org",
        "https://hyperevm.rpc.sentio.xyz",
      ],
      multicall3: hyperEvm.contracts.multicall3.address,
    });
    return [await readHxxi(client)];
  },
});
