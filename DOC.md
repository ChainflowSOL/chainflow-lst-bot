# chainSOL Commission-Return Bot - Ops Handover

## What it does
Once per epoch, computes chainSOL's share of the Chainflow validator's inflation +
MEV commission and transfers that SOL into the chainSOL pool's **reserve stake
account**, which raises the SOL-per-chainSOL exchange rate for holders. Native
delegators' commission is untouched. Read the full design in the TDD.


---

## Runtime
- **Node.js ≥ 20** (uses global `fetch` + `AbortSignal.timeout`). Tested on 20/25.
- Single **long-lived process** (a poll loop) - run under systemd / pm2 / a Docker
  restart policy so it restarts on crash. Low CPU/memory.
- Outbound HTTPS to the Solana RPC and to Jito's API (`kobe.mainnet.jito.network`).

## Build & run
```bash
npm install
npm run build          # tsc -> dist/
npm start              # long-running watcher loop (node dist/index.js)
npm run once           # single tick (for cron-style / testing)
npm run probe          # read-only diagnostics (no signer, no transfer)
npm run report         # reconciliation over the ledger (read-only)
```

## Fixed on-chain identifiers
| Thing | Value |
|---|---|
| Pool state account (`POOL_ADDRESS`) | `EftfAMLXMdtKJGEDQgSEmyVzzF1WYWpwEePwG3ex1Guc` |
| Reserve = transfer destination (auto-derived) | `9wAkLgV7UCxZWs99WQgCbZwuzLTH8SYypkJQFGhu7taD` |
| Validator vote account | `CAf8jfgqhia5VNrEF4A7Y9VLD3numMq9DVSceq7cPhNY` |

The bot reads the reserve **from** the pool state account; you only configure
`POOL_ADDRESS`.

---

## Environment variables 
| Var | Required | Default | Notes |
|---|---|---|---|
| `SOLANA_RPC_URL` | yes | - |  |
| `DRY_RUN` | no | `true` | **Keep `true` until go-live is approved.** |
| `POOL_ADDRESS` | no | - | Set to `EftfAMLX…` (above). Bot idles until set. |
| `MEV_SOURCE` | no | `jito-api` | Production value. `manual`/`balance-delta` are for testing. |
| `JITO_API_URL` | no | `https://kobe.mainnet.jito.network` | Jito rewards API base. |
| `MAX_REFUND_SOL` | yes | - | Hard per-epoch cap; aborts + alerts if exceeded. Set above expected refund. |
| `RETURN_BPS` | no | `10000` | 10000 = return 100% of chainSOL's share. |
| `SIGNER_SECRET_KEY` | when `DRY_RUN=false` | - | **SECRET.** base58 or JSON byte array. |
| `MIN_SIGNER_BALANCE_SOL` | no | `0.5` | Fee-buffer floor; won't send if it'd drop below this. |
| `LOW_BALANCE_ALERT_SOL` | no | `1` | Alerts each tick when signer balance is below this (top-up warning). |
| `START_EPOCH` | no | `0` | Ignore epochs before this. Set to the epoch you go live to avoid back-processing. |
| `POLL_INTERVAL_MS` | no | `60000` | Watcher poll cadence. |
| `MIN_EPOCH_AGE_MINUTES` | no | `180` | Wait this long into a new epoch before settling the prior one. |
| `LEDGER_PATH` | no | `./data/ledger.json` | See Persistence. |

---

## Persistence - IMPORTANT
`LEDGER_PATH` (`./data/ledger.json`) is **critical state**, not a log. It provides:
- **Idempotency** - prevents paying the same epoch twice.
- The **MEV balance-delta baseline** (only if that source is ever used).
- The **audit trail** for reconciliation.

**Requirements:** put it on a **persistent volume** and **back it up**. If it's lost,
the bot can re-pay already-settled epochs (bounded by `MAX_REFUND_SOL` and
`START_EPOCH`, but still). 

---

## Signer wallet 
The bot only **spends** from a dedicated wallet; it does NOT claim commission.
- Create a **dedicated keypair** used for nothing else.
- Fund it from treasury and **keep it topped up** above `LOW_BALANCE_ALERT_SOL`.
- Store its key in a secrets manager; inject as `SIGNER_SECRET_KEY` at runtime.
- Refunds scale with chainSOL TVL (currently ~0), so a modest float is plenty at
  launch; revisit as TVL grows.

---

## Monitoring & alerting
- Logs are **single-line structured JSON** on stdout/stderr - ship to any aggregator.
- Operator alerts are emitted at **`level:"error"` with `msg` starting `ALERT:`**
  (cap breach, transfer failure, signer key load failure, low float).
  **Until webhook routing is added (see Outstanding), alert on: `level==error` OR
  `msg` contains `ALERT:`.**
- Watch the per-tick `Epoch outcome` value: `processed` / `already-processed` /
  `not-ready` (normal, will retry) vs `capped` / `error` (needs a human).
- Run `npm run report` on a schedule; it exits non-zero when something needs
  attention (stuck epochs, missing signatures).

---

## Reference
- `src/index.ts` watcher loop · `src/runEpoch.ts` per-epoch logic ·
  `src/readers/*` inputs · `src/calculator.ts` prorating · `src/signer.ts` transfer ·
  `src/ledger.ts` state · `src/report.ts` reconciliation.
- `.env.example` documents every variable.