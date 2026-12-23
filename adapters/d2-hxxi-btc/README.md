# D2 Finance hXXI BTC

`d2-hxxi-btc` tracks the [hXXI BTC vault](https://d2.finance/strategies/999/0xf44f49E6577B3934f981C6f0629d15154d2606E6) on HyperEVM (chain 999). Users deposit Unit Bitcoin (uBTC) for hXXI shares. [D2 trades in rounds](https://gitbook.d2.finance/protocol/architecture). The manager may deploy funds through a [trading wallet](https://gitbook.d2.finance/disclaimers/disclaimer-and-restrictions). The price per share reflects gains and losses when funds return.

## What the row means

- **TVL** is the [parent vault’s](https://hyperevmscan.io/address/0xf44f49E6577B3934f981C6f0629d15154d2606E6#code) `totalAssets() / 1e8`. It reports the amount deployed while funds are in custody. Adding wallet or sub-vault balances would count the same assets twice. The pipeline converts the uBTC balance to USD at its BTC price, assuming parity. Open trades can change what users ultimately receive.
- **APY** is the growth in uBTC per hXXI, after fees, over the last completed rounds. The share price only moves when a round settles and rounds run anywhere from one to eleven weeks, so a fixed 30-day window would annualize an 80-day gain as if it took 30 days and then read 0% until the next settlement. The adapter uses whole rounds spanning at least 30 days instead: `100 × ((end / start) ^ (365 / elapsedDays) − 1)`.
- **Window**: from the start of a round to the start of the current one, both read from `epochs(id)`. Once the current round's funds are back, the window runs to now until the next round starts. The rate therefore holds steady during a round and changes when one settles.
- **Open trades** are never included. A round past its scheduled end but still in custody is not settled. Losses stay negative. Rounds that net to exactly nothing give a verified 0% with `allowZeroRate`.
- **Metadata** includes the first and last round counted, the window's timestamps in seconds and share prices, the current round's end time and the deposit cap. The scheduled end does not promise liquidity. A cap above TVL does not imply deposits are open.

## Data sources and safeguards

The [vault](https://hyperevmscan.io/address/0xf44f49E6577B3934f981C6f0629d15154d2606E6#code) must return [Unit’s uBTC address](https://hyperevmscan.io/address/0x9FDBdA0A5e284c32744D2f17Ee5c74B284993463). The adapter checks each share quote against the vault’s ERC-4626 formula, including one virtual asset unit and one virtual share unit.

Each snapshot reads the block number, timestamp, chain ID and vault values in a single Multicall3 call. A provider that serves current state for an old block fails the check. Missing state, invalid prices, wrong units and stale headers fail the run. No rate is filled in.

The optional `BITCOINYIELD_RPC_HYPEREVM` setting takes an archive RPC URL. Without it, the adapter uses [dRPC](https://hyperliquid.drpc.org) and [Sentio](https://hyperevm.rpc.sentio.xyz). [Hyperliquid’s default endpoint lacks historical state](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/json-rpc). Budget four multicalls plus about seven block header reads per hourly run. No D2 API key or wallet is needed.

## Local checks

```sh
pnpm build
pnpm cli test d2-hxxi-btc
pnpm cli validate d2-hxxi-btc
pnpm exec tsx --test tests/d2-hxxi-btc.test.ts
```

Validation should accept one row and drop none. Compare the uBTC balance and share price with D2’s vault page. The website product slug must match `d2-hxxi-btc`. Label the rate **APY on completed rounds** and explain that it excludes gains and losses on open trades.
