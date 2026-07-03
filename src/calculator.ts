import { Config, LAMPORTS_PER_SOL } from "./config";

export interface RefundComputation {
  inflationCommission: bigint;
  mevCommission: bigint;
  totalCommission: bigint;
  lstActiveStake: bigint;
  totalActiveStake: bigint;
  /** LST share of validator stake, as a float for logging only. */
  stakeFraction: number;
  /** Final amount to transfer into the reserve (lamports). */
  refund: bigint;
  /** True if refund exceeds the configured per-epoch safety cap. */
  exceedsCap: boolean;
}

/**
 * refund = (inflationCommission + mevCommission)
 *          * (lstActiveStake / totalActiveStake)
 *          * (returnBps / 10000)
 *
 * All arithmetic is integer (lamports) with multiplication before division to
 * avoid precision loss. Floor division means we never over-refund by rounding.
 */
export function computeRefund(
  inflationCommission: bigint,
  mevCommission: bigint,
  lstActiveStake: bigint,
  totalActiveStake: bigint,
  config: Config
): RefundComputation {
  const totalCommission = inflationCommission + mevCommission;

  let refund = 0n;
  if (totalActiveStake > 0n) {
    refund =
      (totalCommission * lstActiveStake * config.returnBps) /
      (totalActiveStake * 10_000n);
  }

  const stakeFraction =
    totalActiveStake === 0n
      ? 0
      : Number(lstActiveStake) / Number(totalActiveStake);

  return {
    inflationCommission,
    mevCommission,
    totalCommission,
    lstActiveStake,
    totalActiveStake,
    stakeFraction,
    refund,
    exceedsCap: refund > config.maxRefundLamports,
  };
}

export function lamportsToSol(lamports: bigint): number {
  return Number(lamports) / Number(LAMPORTS_PER_SOL);
}
