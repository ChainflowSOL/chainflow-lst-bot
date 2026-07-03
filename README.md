# Chainflow LST Commission & MEV Return Bot

Returns the **LST-attributable share** of Chainflow's validator commission and
MEV back into the Sanctum pool each epoch, lifting the SOL-per-LST exchange rate
(and holder APY) without minting new tokens. Native stakers' commission is
untouched.

See the design doc for the full rationale and economics. This README covers
running the service.

## How it works (per epoch)

Once per epoch, for the epoch that just closed (`current - 1`):

1. Wait until inflation rewards (partitioned, start of epoch) and Jito MEV
   (after the merkle root is posted) have finalized.
2. Read the inflation commission (`getInflationReward` on the vote account) and
   the MEV commission (see [MEV source](#mev-commission-source)).
3. Read the pool's active stake on Chainflow and Chainflow's total active stake.
4. Compute:
   ```
   refund = (inflationCommission + mevCommission)
            × (lstActiveStake / totalActiveStake)
            × (RETURN_BPS / 10000)
   ```
5. Enforce the per-epoch safety cap.
6. Transfer `refund` SOL into the pool's reserve stake account.
7. Record everything to the ledger (idempotent — an epoch is never paid twice).

The reserve transfer is picked up by Sanctum's next `UpdateStakePoolBalance`
crank, which raises the exchange rate for all holders.

## Setup

```bash
npm install
cp .env.example .env   # then fill it in
npm run build
```

Run a single pass (cron-friendly):

```bash
npm run once
```

Run the watcher loop:

```bash
npm start
```

## Configuration

All config is via `.env` (see `.env.example`). Known values (Chainflow's vote
account, program IDs, the 5% / 10% rates) are baked into `src/config.ts`.

Required: `SOLANA_RPC_URL`, `POOL_ADDRESS`, `MAX_REFUND_SOL`.
Key knobs: `DRY_RUN` (default `true`), `RETURN_BPS` (default `10000` = 100%),
`MEV_SOURCE`, `START_EPOCH`, `MIN_EPOCH_AGE_MINUTES`.

## Three things still pending

The pipeline is complete; these external inputs need wiring before going live:

1. **MEV commission destination** — the Jito tip-distribution recipient. Drives
   `MEV_SOURCE` / `MEV_COMMISSION_DESTINATION`.
2. **Signer + key custody** — `SIGNER_SECRET_KEY`. Prefer a dedicated wallet
   that only holds the refund float, with the key in a secrets manager / KMS.
3. **Pool & reserve address** — `POOL_ADDRESS`, provided by Sanctum once the LST
   is created. The reserve is derived from pool state automatically.

## MEV commission source

Where the 10% MEV commission lands determines how we read it. Selectable via
`MEV_SOURCE`:

- `manual` — uses `MEV_MANUAL_SOL`. Good for dry-run, end-to-end pipeline tests
  before the destination is decided.
- `balance-delta` — measures inflow to `MEV_COMMISSION_DESTINATION` since the
  last run. Works if that wallet is **dedicated** to MEV commission and isn't
  swept out-of-band between runs.
- `jito-api` — **not yet implemented.** The recommended production path: read
  the exact per-epoch commission from Jito's tip-distribution account (or
  rewards API) rather than inferring it from balances. Implement
  `readMevFromJito` in `src/readers/mev.ts` once the data source is fixed.

## Testing

Validate the read path with just an RPC URL — no funds, no signer. Build first
(`npm run build`).

**1. Probe the readers (no pool needed).** Against the live Chainflow validator:

```bash
SOLANA_RPC_URL=<rpc> npm run probe
```

Prints the current epoch, the inflation commission for the last closed epoch
(`getInflationReward` on the vote account), and Chainflow's total activated
stake. The key check: the inflation commission is a sensible, non-null number on
your RPC provider — that's the load-bearing assumption. Probe a specific epoch:

```bash
SOLANA_RPC_URL=<rpc> npm run probe 812
```

**2. Probe against the pool.** Add the LST's pool address:

```bash
SOLANA_RPC_URL=<rpc> POOL_ADDRESS=<pool> npm run probe
```

Prints the reserve, exchange rate, and the LST's stake share of Chainflow —
i.e. the multiplier the refund uses. (If you point it at a pool that doesn't
delegate to Chainflow, it lists the validators that pool *does* hold so you can
set `VALIDATOR_VOTE_ACCOUNT` to one for testing.)

**3. Dry-run the full loop.** `DRY_RUN=true` + `MEV_SOURCE=manual` runs
read → compute → cap-check → (no) transfer → ledger write:

```bash
DRY_RUN=true MEV_SOURCE=manual MEV_MANUAL_SOL=1 MAX_REFUND_SOL=50 \
  SOLANA_RPC_URL=<rpc> POOL_ADDRESS=<pool> npm run once
```

Logs the refund it *would* send and the resulting exchange rate; check
`data/ledger.json` afterward. Re-running is a no-op (idempotency).

Once you've watched real epochs compute sensibly and finalized the MEV source +
signer, flip `DRY_RUN=false` with a conservative `MAX_REFUND_SOL`.

## Recommended rollout

1. `DRY_RUN=true`, `MEV_SOURCE=manual` — point at the live pool once it exists
   and watch the computed refunds and exchange rate in the logs for several
   epochs. Confirm `getInflationReward` returns sensible commission on your RPC.
2. Finalize the MEV source and signer; reconcile the ledger's logged refunds
   against your actual commission.
3. Flip `DRY_RUN=false` with a conservative `MAX_REFUND_SOL`, then loosen the
   cap once it's proven stable.

## Safety

- **Dry-run first** — no transfers until you've validated several epochs.
- **Per-epoch cap** (`MAX_REFUND_SOL`) — aborts + alerts on any refund above the
  bound, which would indicate a bug or data anomaly.
- **Idempotency** — the ledger prevents double-paying an epoch.
- **Signer floor** (`MIN_SIGNER_BALANCE_SOL`) — transfers are blocked if they'd
  breach the fee buffer.
- **Alerts** — `alert()` in `src/logger.ts` is a stub; wire it to your paging
  channel before production.

## Layout

```
src/
  config.ts            constants + validated env
  logger.ts            structured logging + alert hook
  solana.ts            RPC connection + lamport/epoch helpers
  calculator.ts        prorating math + cap check
  ledger.ts            durable per-epoch records + idempotency
  signer.ts            keypair load + reserve transfer (dry-run aware)
  runEpoch.ts          per-epoch orchestration
  index.ts             entrypoint (watcher loop / --once)
  readers/
    pool.ts            reserve + LST stake + total stake
    inflation.ts       inflation commission via getInflationReward
    mev.ts             MEV commission (pluggable source)
```
