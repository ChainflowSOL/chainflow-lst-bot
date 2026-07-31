import * as fs from "fs";
import * as path from "path";

export interface EpochRecord {
  epoch: number;
  processedAt: string;
  dryRun: boolean;
  /** Validator-wide inflation commission for the epoch. */
  inflationCommission: string;
  /** Validator-wide MEV commission for the epoch. */
  mevCommission: string;
  mevSource: string;
  /** The LST's attributable share of each (what we actually return). */
  inflationCommissionLst: string;
  mevCommissionLst: string;
  /** Net inflation reward the pool's stake earned this epoch. */
  lstReward: string;
  /** Stake actually delegated & earning during the epoch (rent excluded). */
  lstEffectiveStake: string;
  /** Validator commission % in force for the epoch. */
  commissionPct: number;
  /** How attribution was derived: reward-derived (exact) or stake-snapshot. */
  basis: string;
  stakeFraction: number;
  refundLamports: string;
  exchangeRateBefore: number;
  txSignature: string | null;
  status: "completed" | "dry-run" | "skipped" | "error";
  note?: string;
}

interface LedgerFile {
  /** Last MEV destination balance observed (for balance-delta source). */
  lastMevDestinationBalance: string | null;
  epochs: Record<string, EpochRecord>;
}

const EMPTY: LedgerFile = { lastMevDestinationBalance: null, epochs: {} };

export class Ledger {
  private data: LedgerFile;

  constructor(private filePath: string) {
    this.data = this.read();
  }

  private read(): LedgerFile {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<LedgerFile>;
      return {
        lastMevDestinationBalance: parsed.lastMevDestinationBalance ?? null,
        epochs: parsed.epochs ?? {},
      };
    } catch {
      return { ...EMPTY };
    }
  }

  private write(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2));
  }

  /** Has this epoch already been successfully handled (completed or dry-run)? */
  isProcessed(epoch: number): boolean {
    const rec = this.data.epochs[String(epoch)];
    return !!rec && (rec.status === "completed" || rec.status === "dry-run");
  }

  /** Highest epoch recorded as completed or dry-run, or null if none yet. */
  lastProcessedEpoch(): number | null {
    const done = Object.values(this.data.epochs)
      .filter((r) => r.status === "completed" || r.status === "dry-run")
      .map((r) => r.epoch);
    return done.length === 0 ? null : Math.max(...done);
  }

  getLastMevDestinationBalance(): bigint | null {
    return this.data.lastMevDestinationBalance === null
      ? null
      : BigInt(this.data.lastMevDestinationBalance);
  }

  setLastMevDestinationBalance(v: bigint): void {
    this.data.lastMevDestinationBalance = v.toString();
    this.write();
  }

  record(rec: EpochRecord): void {
    this.data.epochs[String(rec.epoch)] = rec;
    this.write();
  }

  /** Sum of all refunds actually sent (completed only) — for reconciliation. */
  totalRefunded(): bigint {
    return Object.values(this.data.epochs)
      .filter((r) => r.status === "completed")
      .reduce((acc, r) => acc + BigInt(r.refundLamports), 0n);
  }

  /** All recorded epochs, ascending by epoch number. */
  allRecords(): EpochRecord[] {
    return Object.values(this.data.epochs).sort((a, b) => a.epoch - b.epoch);
  }

  /**
   * Reconciliation summary (design doc §11): what the bot observed, what it
   * intended to return, what it actually sent, and what is stuck needing a human.
   */
  reconcile(): Reconciliation {
    const records = this.allRecords();
    const sum = (rs: EpochRecord[], f: (r: EpochRecord) => string): bigint =>
      rs.reduce((acc, r) => acc + BigInt(f(r)), 0n);

    // Older records may predate the LST-attributable fields.
    const attributable = (r: EpochRecord): bigint =>
      BigInt(r.inflationCommissionLst ?? "0") + BigInt(r.mevCommissionLst ?? "0");

    const byStatus: Record<string, number> = {};
    for (const r of records) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;

    const completed = records.filter((r) => r.status === "completed");
    const dryRun = records.filter((r) => r.status === "dry-run");
    const errored = records.filter((r) => r.status === "error");

    // Completed with a positive refund but no signature = an accounting anomaly.
    const sentMissingSignature = completed.filter(
      (r) => BigInt(r.refundLamports) > 0n && !r.txSignature
    );

    return {
      epochCount: records.length,
      byStatus,
      totalInflationCommission: sum(records, (r) => r.inflationCommission),
      totalMevCommission: sum(records, (r) => r.mevCommission),
      totalAttributable: records.reduce((a, r) => a + attributable(r), 0n),
      totalRefundSent: sum(completed, (r) => r.refundLamports),
      totalRefundDryRun: sum(dryRun, (r) => r.refundLamports),
      totalRefundBlocked: sum(errored, (r) => r.refundLamports),
      needsAttention: errored,
      sentMissingSignature,
      records,
    };
  }
}

export interface Reconciliation {
  epochCount: number;
  byStatus: Record<string, number>;
  /** Total inflation commission observed across all recorded epochs (lamports). */
  totalInflationCommission: bigint;
  /** Total MEV commission observed across all recorded epochs (lamports). */
  totalMevCommission: bigint;
  /** Total LST-attributable commission across all recorded epochs (what we owe). */
  totalAttributable: bigint;
  /** Sum of refunds actually sent on-chain (completed). */
  totalRefundSent: bigint;
  /** Sum of refunds computed in dry-run (would-send). */
  totalRefundDryRun: bigint;
  /** Sum of refunds computed but blocked (error/cap) — stuck, needs a human. */
  totalRefundBlocked: bigint;
  /** Epochs in an error state (failed transfer or cap breach). */
  needsAttention: EpochRecord[];
  /** Completed epochs with a positive refund but no tx signature (anomaly). */
  sentMissingSignature: EpochRecord[];
  records: EpochRecord[];
}
