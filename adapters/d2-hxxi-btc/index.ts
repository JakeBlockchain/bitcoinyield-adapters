import { parseAbi, type PublicClient } from "viem";
import { hyperEvm } from "viem/chains";
import {
  defineAdapter,
  getEvmClient,
  math,
  requirePositive,
  type AdapterResult,
} from "@bitcoinyield/adapters";
import { findBlockAtTime } from "../../src/core/utils/yield.js";

const VAULT = "0xf44f49E6577B3934f981C6f0629d15154d2606E6";
const UBTC = "0x9FDBdA0A5e284c32744D2f17Ee5c74B284993463";
const MULTICALL = hyperEvm.contracts.multicall3.address;
const DECIMALS = 8;
const ONE_SHARE = 10n ** BigInt(DECIMALS);
const DAY = 86_400n;
const WINDOW = 30n * DAY;

const abi = parseAbi([
  "function getBlockNumber() view returns (uint256)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
  "function getChainId() view returns (uint256)",
  "function asset() view returns (address)",
  "function decimals() view returns (uint8)",
  "function totalAssets() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function convertToAssets(uint256) view returns (uint256)",
  "function getCurrentEpoch() view returns (uint256)",
  "function getCurrentEpochInfo() view returns (uint256, uint256, uint256)",
  "function custodied() view returns (bool)",
  "function maxDeposits() view returns (uint256)",
]);

type BlockRef = { number: bigint; timestamp: bigint };

async function snapshot(client: PublicClient, block: BlockRef) {
  const context = { address: MULTICALL, abi };
  const vault = { address: VAULT, abi } as const;
  // Some HyperEVM nodes silently substitute latest state for old blocks.
  // Read the actual execution context and vault data in ONE eth_call.
  const [
    height,
    time,
    chainId,
    asset,
    assetDecimals,
    shareDecimals,
    assets,
    supply,
    price,
    epoch,
    [, , end],
    custodied,
    cap,
  ] = await client.multicall({
    blockNumber: block.number,
    allowFailure: false,
    batchSize: 0,
    contracts: [
      { ...context, functionName: "getBlockNumber" },
      { ...context, functionName: "getCurrentBlockTimestamp" },
      { ...context, functionName: "getChainId" },
      { ...vault, functionName: "asset" },
      { address: UBTC, abi, functionName: "decimals" },
      { ...vault, functionName: "decimals" },
      { ...vault, functionName: "totalAssets" },
      { ...vault, functionName: "totalSupply" },
      { ...vault, functionName: "convertToAssets", args: [ONE_SHARE] },
      { ...vault, functionName: "getCurrentEpoch" },
      { ...vault, functionName: "getCurrentEpochInfo" },
      { ...vault, functionName: "custodied" },
      { ...vault, functionName: "maxDeposits" },
    ],
  });

  if (height !== block.number || time !== block.timestamp) {
    throw new Error(
      `hXXI requires archive state at block ${block.number}, RPC returned block ${height} at ${time}`,
    );
  }
  if (
    chainId !== BigInt(hyperEvm.id) ||
    asset.toLowerCase() !== UBTC.toLowerCase() ||
    assetDecimals !== DECIMALS ||
    shareDecimals !== DECIMALS
  ) {
    throw new Error("Unexpected hXXI chain, vault asset or decimals");
  }
  // VaultV3 uses OpenZeppelin ERC-4626 with a zero decimals offset.
  // Its virtual asset and share can change the rounded result by one sat.
  if (
    assets <= 0n ||
    supply <= 0n ||
    price <= 0n ||
    price !== ((assets + 1n) * ONE_SHARE) / (supply + 1n)
  ) {
    throw new Error(
      `Invalid hXXI assets, supply or share price at block ${height}`,
    );
  }
  return { assets, price, epoch, end, custodied, cap };
}

export async function readHxxi(
  client: PublicClient,
  nowMs = Date.now(),
): Promise<AdapterResult> {
  const latest = await client.getBlock({ blockTag: "latest" });
  const age = BigInt(Math.floor(nowMs / 1000)) - latest.timestamp;
  if (age > 900n || age < -60n)
    throw new Error("Stale or future HyperEVM head");

  const baseline = await findBlockAtTime(
    client,
    latest.timestamp - WINDOW,
    latest,
  );
  const seconds = latest.timestamp - baseline.timestamp;
  if (seconds < WINDOW - 600n || seconds > WINDOW + 600n) {
    throw new Error("Missing HyperEVM block near the 30-day baseline");
  }
  const [before, after] = await Promise.all([
    snapshot(client, baseline),
    snapshot(client, latest),
  ]);
  const windowDays = Number(seconds) / Number(DAY);
  // convertToAssets remains meaningful while redemptions are locked.
  // The share price includes completed rounds only, net of vault fees.
  const growth = math.div(after.price, before.price);
  return {
    symbol: "uBTC",
    tvlBtc: requirePositive(
      math.fromUnits(after.assets, DECIMALS),
      "hXXI totalAssets",
    ),
    rate: (Math.pow(growth, 365 / windowDays) - 1) * 100,
    rateType: "apy",
    metadata: {
      chainId: hyperEvm.id,
      vaultAddress: VAULT,
      assetAddress: UBTC,
      rateSource: "onchain-30d-settled-share-price-apy",
      windowDays,
      blockNumber: Number(latest.number),
      blockTimestamp: Number(latest.timestamp),
      baselineBlockNumber: Number(baseline.number),
      baselineTimestamp: Number(baseline.timestamp),
      sharePrice: math.fromUnits(after.price, DECIMALS),
      sharePrice30dAgo: math.fromUnits(before.price, DECIMALS),
      epoch: Number(after.epoch),
      epoch30dAgo: Number(before.epoch),
      epochEnd: Number(after.end),
      custodied: after.custodied,
      custodied30dAgo: before.custodied,
      maxDepositsBtc: math.fromUnits(after.cap, DECIMALS),
      // No settlement in a window is normal. Never opt in on a failed read.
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
      multicall3: MULTICALL,
    });
    return [await readHxxi(client)];
  },
});
