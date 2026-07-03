import { Connection } from "@solana/web3.js";
import { Config } from "../config";
import { getBalanceLamports } from "../solana";
import { log } from "../logger";

export interface MevCommission {
  /** MEV commission lamports earned for the epoch. */
  amount: bigint;
  /** False if Jito hasn't finalized/distributed the epoch yet. */
  ready: boolean;
  /** Which source produced this number. */
  source: string;
  /**
   * For balance-delta: the destination balance observed now, to persist for
   * the next run's delta. Undefined for other sources.
   */
  observedDestinationBalance?: bigint;
}

/**
 * ====================================================================
 * MEV COMMISSION — how much of the epoch's MEV Chainflow kept as commission
 * ====================================================================
 *   MEV_SOURCE=jito-api      -> PRODUCTION. Query Jito's rewards API by vote
 *                               account + epoch and compute the commission
 *                               exactly (revenue * commission_bps / 10000).
 *   MEV_SOURCE=balance-delta -> fallback: infer inflow to
 *                               MEV_COMMISSION_DESTINATION since the last run.
 *   MEV_SOURCE=manual        -> use MEV_MANUAL_SOL (dry-run / pipeline tests).
 *
 * Note: jito-api keys off the *vote account* (config.validatorVoteAccount),
 * which we already know — it does NOT require the MEV commission destination
 * address. The destination is only needed for the balance-delta fallback.
 */
export async function readMevCommission(
  conn: Connection,
  config: Config,
  epoch: number,
  priorDestinationBalance: bigint | null
): Promise<MevCommission> {
  switch (config.mevSource) {
    case "manual":
      return readMevManual(config);
    case "balance-delta":
      return readMevByBalanceDelta(conn, config, priorDestinationBalance);
    case "jito-api":
      return readMevFromJito(conn, config, epoch);
    default:
      throw new Error(`Unknown MEV_SOURCE: ${config.mevSource}`);
  }
}

function readMevManual(config: Config): MevCommission {
  if (config.mevManualSol === null) {
    log.warn("MEV_SOURCE=manual but MEV_MANUAL_SOL unset; treating MEV as 0");
    return { amount: 0n, ready: true, source: "manual(unset->0)" };
  }
  return { amount: config.mevManualSol, ready: true, source: "manual" };
}

/**
 * Simple path for the common case: a DEDICATED destination wallet that only
 * ever receives MEV commission and is not spent from by this bot. The inflow
 * since the previous run equals the epoch's MEV commission.
 *
 * Caveats (documented in README): breaks if the wallet is shared, is swept
 * out-of-band between runs, or if a run is skipped. Prefer the Jito read for
 * production once the destination is finalized.
 */
async function readMevByBalanceDelta(
  conn: Connection,
  config: Config,
  priorDestinationBalance: bigint | null
): Promise<MevCommission> {
  if (!config.mevCommissionDestination) {
    throw new Error(
      "MEV_SOURCE=balance-delta requires MEV_COMMISSION_DESTINATION to be set."
    );
  }
  const current = await getBalanceLamports(
    conn,
    config.mevCommissionDestination
  );

  if (priorDestinationBalance === null) {
    // First run: no baseline yet. Record the baseline, return 0, and let the
    // next epoch produce a real delta.
    log.warn(
      "No prior MEV destination baseline; recording one and counting 0 this run."
    );
    return {
      amount: 0n,
      ready: true,
      source: "balance-delta(baseline)",
      observedDestinationBalance: current,
    };
  }

  const delta = current > priorDestinationBalance ? current - priorDestinationBalance : 0n;
  return {
    amount: delta,
    ready: true,
    source: "balance-delta",
    observedDestinationBalance: current,
  };
}

/**
 * Production-grade reader: pull the exact MEV commission for the epoch from
 * Jito's rewards API (the mainnet "Kobe" endpoint by default).
 *
 *   GET {jitoApiUrl}/api/v1/validator_rewards?vote_account=<vote>&epoch=<N>
 *
 * The API reports `mev_revenue` — the epoch's TOTAL MEV in lamports, BEFORE
 * commission — and `mev_commission` in basis points (10000 = 100%). The
 * validator's commission is therefore:
 *
 *   commission_lamports = mev_revenue * mev_commission_bps / 10000
 *
 * Jito only publishes an epoch once its merkle root is uploaded (typically a
 * few hours into the next epoch). Until then the epoch is absent / has no
 * revenue, and we return ready=false so the watcher retries later.
 *
 * Trust note: this relies on Jito's off-chain API. The trustless alternative
 * is to read the on-chain Tip Distribution Account (program
 * 4R3gSG8BpU4t19KYj8CfnbtRpnT8gtk4dvTHxVRwc2r7, PDA from vote account + epoch)
 * directly — a possible future hardening step.
 */
interface JitoRewardRow {
  epoch?: number | string;
  vote_account?: string;
  mev_revenue?: number | string | null;
  mev_rewards?: number | string | null;
  mev_commission?: number | string | null;
  mev_commission_bps?: number | string | null;
}

/** Parse an integer-lamports value that may arrive as a number or string. */
function toLamports(v: number | string | null | undefined): bigint | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (s === "" || !/^-?\d+$/.test(s)) return null;
  return BigInt(s);
}

async function readMevFromJito(
  _conn: Connection,
  config: Config,
  epoch: number
): Promise<MevCommission> {
  const base = config.jitoApiUrl.replace(/\/+$/, "");
  const vote = config.validatorVoteAccount.toBase58();
  const url = `${base}/api/v1/validator_rewards?vote_account=${vote}&epoch=${epoch}`;

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(
      `Jito API request failed (${url}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (!res.ok) {
    throw new Error(`Jito API returned HTTP ${res.status} for ${url}`);
  }

  const body: unknown = await res.json();
  const rows: JitoRewardRow[] = Array.isArray(body)
    ? (body as JitoRewardRow[])
    : ((body as Record<string, unknown>)?.validators as JitoRewardRow[]) ??
      ((body as Record<string, unknown>)?.rewards as JitoRewardRow[]) ??
      ((body as Record<string, unknown>)?.data as JitoRewardRow[]) ??
      [];

  const row = rows.find((r) => Number(r.epoch) === epoch);
  if (!row) {
    // Epoch not published by Jito yet -> not ready; the watcher will retry.
    log.info("Jito has not published this epoch yet; will retry", { epoch });
    return { amount: 0n, ready: false, source: "jito-api" };
  }

  const revenue = toLamports(row.mev_revenue ?? row.mev_rewards);
  const bpsRaw = row.mev_commission ?? row.mev_commission_bps;
  const bps = toLamports(bpsRaw);
  if (revenue === null || bps === null) {
    // Row exists but commission isn't finalized (nulls) -> treat as not ready.
    log.info("Jito row present but revenue/commission not finalized", {
      epoch,
      mev_revenue: row.mev_revenue ?? row.mev_rewards ?? null,
      mev_commission: bpsRaw ?? null,
    });
    return { amount: 0n, ready: false, source: "jito-api" };
  }

  // commission = revenue * bps / 10000, integer math, floored (never over-refund).
  const amount = (revenue * bps) / 10_000n;
  log.info("Jito MEV commission read", {
    epoch,
    mevRevenueLamports: revenue.toString(),
    mevCommissionBps: bps.toString(),
    commissionLamports: amount.toString(),
  });
  return { amount, ready: true, source: "jito-api" };
}
