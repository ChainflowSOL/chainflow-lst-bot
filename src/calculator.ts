import { Config, LAMPORTS_PER_SOL } from "./config";
import { log } from "./logger";

export interface RefundInputs {
  /** Validator-wide inflation commission for the epoch (the vote account's reward). */
  totalInflationCommission: bigint;
  /** Validator-wide MEV commission for the epoch (from Jito). */
  totalMevCommission: bigint;
  /** Net inflation reward the pool's stake earned that epoch (post-commission). */
  lstReward: bigint;
  /** Validator commission % in force for that epoch. */
  commissionPct: number;
  /**
   * Only used when the reward-derived basis is impossible (commission 0% or
   * 100%). A current-snapshot stake ratio — an approximation.
   */
  fallback?: { lstStake: bigint; totalStake: bigint };
}

export interface RefundComputation {
  totalInflationCommission: bigint;
  totalMevCommission: bigint;
  /** The LST's share of the inflation commission (lamports). */
  inflationCommissionLst: bigint;
  /** The LST's share of the MEV commission (lamports). */
  mevCommissionLst: bigint;
  /** Sum of the two — the LST-attributable commission before RETURN_BPS. */
  lstAttributable: bigint;
  /** LST share of validator stake, for logging/audit only. */
  stakeFraction: number;
  /** Final amount to transfer into the reserve (lamports). */
  refund: bigint;
  exceedsCap: boolean;
  /** How the attribution was derived. */
  basis: "reward-derived" | "stake-snapshot";
}

/**
 * Attributes the epoch's commission to the LST using what the pool's stake
 * ACTUALLY earned that epoch, rather than a snapshot of today's stake.
 *
 * Let r = the pool's net inflation reward for the epoch, c = commission %,
 * C = the validator's total inflation commission, M = its total MEV commission.
 * Since the staker keeps (100-c)% of gross:
 *
 *   lstGross               = r * 100 / (100 - c)
 *   inflationCommissionLst = lstGross * c / 100 = r * c / (100 - c)
 *   totalGross             = C * 100 / c
 *   stakeFraction          = lstGross / totalGross = r*c / (C * (100 - c))
 *   mevCommissionLst       = M * stakeFraction
 *   refund                 = (inflationCommissionLst + mevCommissionLst) * RETURN_BPS / 10000
 *
 * This is exact for inflation and correctly stake-weighted for MEV, and it is
 * immune to two failure modes of the naive approach: (a) stake deposited AFTER
 * the epoch closed inflating the fraction, and (b) the stake account's rent
 * reserve being counted as delegated stake. Integer math throughout, with
 * multiplication before division; floor division means we never over-refund.
 */
export function computeRefund(
  inputs: RefundInputs,
  config: Config
): RefundComputation {
  const {
    totalInflationCommission,
    totalMevCommission,
    lstReward,
    commissionPct,
    fallback,
  } = inputs;

  const c = BigInt(Math.round(commissionPct));
  const canDerive = c > 0n && c < 100n && totalInflationCommission > 0n;

  let inflationCommissionLst = 0n;
  let mevCommissionLst = 0n;
  let stakeFraction = 0;
  let basis: RefundComputation["basis"];

  if (canDerive) {
    basis = "reward-derived";
    inflationCommissionLst = (lstReward * c) / (100n - c);

    // stakeFraction = lstGross / totalGross = (r*c) / (C * (100-c))
    const num = lstReward * c;
    const den = totalInflationCommission * (100n - c);
    mevCommissionLst = (totalMevCommission * num) / den;
    stakeFraction = Number(num) / Number(den);
  } else {
    // Commission is 0% or 100% (or there was no inflation commission), so the
    // reward cannot reveal the stake ratio. Fall back to a current snapshot.
    basis = "stake-snapshot";
    log.warn(
      "Cannot derive attribution from rewards (commission 0% or 100%); " +
        "falling back to a current-stake snapshot — this is an approximation",
      { commissionPct, totalInflationCommission }
    );
    if (fallback && fallback.totalStake > 0n) {
      inflationCommissionLst =
        (totalInflationCommission * fallback.lstStake) / fallback.totalStake;
      mevCommissionLst =
        (totalMevCommission * fallback.lstStake) / fallback.totalStake;
      stakeFraction = Number(fallback.lstStake) / Number(fallback.totalStake);
    }
  }

  const lstAttributable = inflationCommissionLst + mevCommissionLst;
  const refund = (lstAttributable * config.returnBps) / 10_000n;

  return {
    totalInflationCommission,
    totalMevCommission,
    inflationCommissionLst,
    mevCommissionLst,
    lstAttributable,
    stakeFraction,
    refund,
    exceedsCap: refund > config.maxRefundLamports,
    basis,
  };
}

export function lamportsToSol(lamports: bigint): number {
  return Number(lamports) / Number(LAMPORTS_PER_SOL);
}
