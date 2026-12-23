import { parseAbi, type PublicClient } from "viem";
import { hyperEvm } from "viem/chains";
import { findBlockAtTime } from "../../src/core/utils/yield.js";

export const VAULT = "0xf44f49E6577B3934f981C6f0629d15154d2606E6";
export const UBTC = "0x9FDBdA0A5e284c32744D2f17Ee5c74B284993463";
export const DECIMALS = 8;
const MULTICALL = hyperEvm.contracts.multicall3.address;
const ONE_SHARE = 10n ** BigInt(DECIMALS);
const MIN_WINDOW = 30n * 86_400n;
// Rounds run anywhere from one to eleven weeks, so 12 reach back well past 30 days.
const MAX_ROUNDS = 12n;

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
  "function custodied() view returns (bool)",
  "function maxDeposits() view returns (uint256)",
  "function epochs(uint256) view returns (uint256 fundingStart, uint256 epochStart, uint256 epochEnd)",
]);

export type BlockRef = { number: bigint; timestamp: bigint };

export interface Round {
  id: bigint;
  start: bigint;
  /** Scheduled end, replaced on-chain by the real one when funds return. */
  end: bigint;
}

export async function snapshot(client: PublicClient, block: BlockRef) {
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
  return { block, assets, price, epoch, custodied, cap };
}

export type Snapshot = Awaited<ReturnType<typeof snapshot>>;

/** The vault's latest rounds, oldest first, as recorded at `latest`. */
export async function readRounds(
  client: PublicClient,
  latest: Snapshot,
): Promise<Round[]> {
  const count = latest.epoch < MAX_ROUNDS ? latest.epoch : MAX_ROUNDS;
  const ids = Array.from(
    { length: Number(count) },
    (_, i) => latest.epoch - count + 1n + BigInt(i),
  );
  const epochs = await client.multicall({
    blockNumber: latest.block.number,
    allowFailure: false,
    batchSize: 0,
    contracts: ids.map(
      (id) =>
        ({
          address: VAULT,
          abi,
          functionName: "epochs",
          args: [id],
        }) as const,
    ),
  });
  return epochs.map(([, start, end], i) => ({ id: ids[i]!, start, end }));
}

/**
 * Picks whole completed rounds covering at least 30 days. The share price
 * only moves when a round settles, so a fixed 30d window would annualize an
 * 80-day gain as if it took 30, then read 0% until the next settlement.
 *
 * `to` is null when the newest settlement is the current state: funds are
 * back and the next round hasn't started. `last` is the newest settled round.
 */
export function completedRounds(
  rounds: Round[],
  latest: Snapshot,
): { from: Round; to: Round | null; last: bigint } {
  const now = latest.block.timestamp;
  const started = rounds.filter((r) => r.start > 0n && r.start <= now);
  const current = started.at(-1);
  if (!current) throw new Error("hXXI has no started round");

  const settled =
    !latest.custodied && (current.id < latest.epoch || current.end <= now);
  const until = settled ? now : current.start;
  const from = started.filter((r) => r.start <= until - MIN_WINDOW).at(-1);
  if (!from) throw new Error("hXXI has no completed rounds covering 30 days");
  return settled
    ? { from, to: null, last: current.id }
    : { from, to: current, last: current.id - 1n };
}

/** Vault state when a round starts: the last one settled, nothing traded yet. */
export async function snapshotAtStart(
  client: PublicClient,
  round: Round,
  latest: Snapshot,
): Promise<Snapshot> {
  const block = await findBlockAtTime(client, round.start, latest.block);
  const off = block.timestamp - round.start;
  if (off > 600n || off < -600n) {
    throw new Error(
      `Missing HyperEVM block near the start of round ${round.id}`,
    );
  }
  return snapshot(client, block);
}
