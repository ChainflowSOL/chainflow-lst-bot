import * as dotenv from "dotenv";
import { loadConfig } from "./config";
import { Ledger } from "./ledger";
import { LAMPORTS_PER_SOL } from "./config";

dotenv.config();

function sol(lamports: bigint): string {
  return (Number(lamports) / Number(LAMPORTS_PER_SOL)).toFixed(6);
}

/**
 * Read-only reconciliation report over the ledger (design doc §11). No RPC, no
 * transfers — just summarizes what the bot has done.
 *
 *   npm run report
 */
function main(): void {
  const config = loadConfig();
  const ledger = new Ledger(config.ledgerPath);
  const r = ledger.reconcile();

  console.log("=".repeat(64));
  console.log(`Reconciliation — ledger: ${config.ledgerPath}`);
  console.log("=".repeat(64));

  if (r.epochCount === 0) {
    console.log("No epochs recorded yet.");
    return;
  }

  const statusLine = Object.entries(r.byStatus)
    .map(([s, n]) => `${s}=${n}`)
    .join("  ");
  console.log(`epochs recorded:        ${r.epochCount}  (${statusLine})`);
  console.log(
    `range:                  ${r.records[0].epoch} … ${
      r.records[r.records.length - 1].epoch
    }`
  );
  console.log("-".repeat(64));
  console.log(`inflation commission:   ${sol(r.totalInflationCommission)} SOL (validator-wide)`);
  console.log(`MEV commission:         ${sol(r.totalMevCommission)} SOL (validator-wide)`);
  console.log(`LST-attributable:       ${sol(r.totalAttributable)} SOL (what we owe chainSOL)`);
  console.log(`refund SENT (on-chain): ${sol(r.totalRefundSent)} SOL`);
  console.log(`refund dry-run (would): ${sol(r.totalRefundDryRun)} SOL`);
  console.log(`refund BLOCKED (stuck): ${sol(r.totalRefundBlocked)} SOL`);
  console.log("-".repeat(64));

  // Per-epoch table (most recent 20).
  console.log("epoch    status      refund(SOL)   attributable(SOL)  basis            tx");
  for (const e of r.records.slice(-20)) {
    const tx = e.txSignature ? e.txSignature.slice(0, 10) + "…" : "—";
    const attr =
      BigInt(e.inflationCommissionLst ?? "0") + BigInt(e.mevCommissionLst ?? "0");
    console.log(
      `${String(e.epoch).padEnd(8)} ${e.status.padEnd(11)} ` +
        `${sol(BigInt(e.refundLamports)).padStart(11)} ` +
        `${sol(attr).padStart(18)}  ${(e.basis ?? "—").padEnd(15)}  ${tx}`
    );
  }

  if (r.needsAttention.length > 0) {
    console.log("\n" + "!".repeat(64));
    console.log(`NEEDS ATTENTION — ${r.needsAttention.length} epoch(s) in error/cap state:`);
    for (const e of r.needsAttention) {
      console.log(`  epoch ${e.epoch}: ${sol(BigInt(e.refundLamports))} SOL — ${e.note ?? "(no note)"}`);
    }
    console.log("!".repeat(64));
  }

  if (r.sentMissingSignature.length > 0) {
    console.log(
      `\nANOMALY: ${r.sentMissingSignature.length} completed epoch(s) with a ` +
        `positive refund but no tx signature: ${r.sentMissingSignature
          .map((e) => e.epoch)
          .join(", ")}`
    );
  }

  const exit = r.needsAttention.length > 0 || r.sentMissingSignature.length > 0;
  console.log("");
  console.log(exit ? "STATUS: attention required" : "STATUS: clean");
  process.exitCode = exit ? 1 : 0;
}

main();
