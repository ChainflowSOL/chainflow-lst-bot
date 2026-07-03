import { Connection } from "@solana/web3.js";
import { Config } from "./config";
import { Ledger, EpochRecord } from "./ledger";
import { readPoolSnapshot } from "./readers/pool";
import { readInflationCommission } from "./readers/inflation";
import { readMevCommission } from "./readers/mev";
import { computeRefund, lamportsToSol } from "./calculator";
import { transferToReserve } from "./signer";
import { log, alert } from "./logger";

export type RunOutcome =
  | "processed"
  | "already-processed"
  | "not-ready"
  | "below-start-epoch"
  | "no-pool"
  | "capped"
  | "error";

/**
 * Process a single target epoch (typically currentEpoch - 1). Idempotent:
 * safe to call repeatedly; it no-ops once an epoch is recorded as done.
 */
export async function runEpoch(
  conn: Connection,
  config: Config,
  ledger: Ledger,
  targetEpoch: number
): Promise<RunOutcome> {
  if (config.startEpoch > 0 && targetEpoch < config.startEpoch) {
    return "below-start-epoch";
  }
  if (ledger.isProcessed(targetEpoch)) {
    return "already-processed";
  }
  if (!config.poolAddress) {
    log.info("POOL_ADDRESS not set; nothing to do until the LST is live.");
    return "no-pool";
  }

  log.info("Processing epoch", { epoch: targetEpoch, dryRun: config.dryRun });

  // --- Read the three inputs ---
  const inflation = await readInflationCommission(
    conn,
    config.validatorVoteAccount,
    targetEpoch
  );
  if (!inflation.ready) {
    log.info("Inflation rewards not distributed yet; will retry", {
      epoch: targetEpoch,
    });
    return "not-ready";
  }

  const mev = await readMevCommission(
    conn,
    config,
    targetEpoch,
    ledger.getLastMevDestinationBalance()
  );
  if (!mev.ready) {
    log.info("MEV commission not finalized yet; will retry", {
      epoch: targetEpoch,
    });
    return "not-ready";
  }

  const pool = await readPoolSnapshot(
    conn,
    config.poolAddress,
    config.validatorVoteAccount
  );

  // --- Compute ---
  const calc = computeRefund(
    inflation.amount,
    mev.amount,
    pool.lstActiveStake,
    pool.totalActiveStake,
    config
  );

  log.info("Computed refund", {
    epoch: targetEpoch,
    inflationCommissionSol: lamportsToSol(calc.inflationCommission),
    mevCommissionSol: lamportsToSol(calc.mevCommission),
    mevSource: mev.source,
    stakeFraction: calc.stakeFraction,
    refundSol: lamportsToSol(calc.refund),
    reserve: pool.reserve.toBase58(),
    exchangeRate: pool.exchangeRate,
  });

  // Persist the MEV baseline regardless of outcome (so balance-delta advances).
  if (mev.observedDestinationBalance !== undefined) {
    ledger.setLastMevDestinationBalance(mev.observedDestinationBalance);
  }

  const baseRecord: Omit<EpochRecord, "status" | "txSignature"> = {
    epoch: targetEpoch,
    processedAt: new Date().toISOString(),
    dryRun: config.dryRun,
    inflationCommission: calc.inflationCommission.toString(),
    mevCommission: calc.mevCommission.toString(),
    mevSource: mev.source,
    lstActiveStake: calc.lstActiveStake.toString(),
    totalActiveStake: calc.totalActiveStake.toString(),
    stakeFraction: calc.stakeFraction,
    refundLamports: calc.refund.toString(),
    exchangeRateBefore: pool.exchangeRate,
  };

  // --- Safety cap ---
  if (calc.exceedsCap) {
    alert("Refund exceeds per-epoch cap — aborting transfer", {
      epoch: targetEpoch,
      refundSol: lamportsToSol(calc.refund),
      capSol: lamportsToSol(config.maxRefundLamports),
    });
    ledger.record({
      ...baseRecord,
      status: "error",
      txSignature: null,
      note: "exceeds MAX_REFUND_SOL cap",
    });
    return "capped";
  }

  if (calc.refund <= 0n) {
    log.info("Nothing to refund this epoch", { epoch: targetEpoch });
    ledger.record({
      ...baseRecord,
      status: config.dryRun ? "dry-run" : "completed",
      txSignature: null,
      note: "zero refund",
    });
    return "processed";
  }

  // --- Transfer ---
  try {
    const result = await transferToReserve(
      conn,
      config,
      pool.reserve,
      calc.refund
    );

    ledger.record({
      ...baseRecord,
      status: result.sent ? "completed" : "dry-run",
      txSignature: result.signature,
    });

    if (result.sent) {
      log.info("Refund sent", {
        epoch: targetEpoch,
        refundSol: lamportsToSol(calc.refund),
        signature: result.signature,
      });
    } else {
      log.info("DRY RUN — refund not sent", {
        epoch: targetEpoch,
        wouldSendSol: lamportsToSol(calc.refund),
      });
    }
    return "processed";
  } catch (err) {
    alert("Transfer failed", {
      epoch: targetEpoch,
      error: err instanceof Error ? err.message : String(err),
    });
    ledger.record({
      ...baseRecord,
      status: "error",
      txSignature: null,
      note: err instanceof Error ? err.message : String(err),
    });
    return "error";
  }
}
