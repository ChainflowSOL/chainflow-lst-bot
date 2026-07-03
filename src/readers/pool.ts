import { Connection, PublicKey } from "@solana/web3.js";
import {
  getStakePoolAccount,
  ValidatorListLayout,
} from "@solana/spl-stake-pool";
import { log } from "../logger";

export interface PoolValidator {
  voteAccount: PublicKey;
  activeStake: bigint;
  transientStake: bigint;
}

export interface PoolInfo {
  /** Reserve stake account — the destination for refunds. */
  reserve: PublicKey;
  /** Current SOL-per-LST exchange rate, for logging/audit. */
  exchangeRate: number;
  totalLamports: bigint;
  poolTokenSupply: bigint;
  /** Every validator the pool currently delegates to. */
  validators: PoolValidator[];
}

export interface PoolSnapshot {
  reserve: PublicKey;
  /** Pool's active stake currently delegated to the target validator (lamports). */
  lstActiveStake: bigint;
  /** Validator's total activated stake across all delegators (lamports). */
  totalActiveStake: bigint;
  exchangeRate: number;
}

function toBig(x: { toString(): string }): bigint {
  return BigInt(x.toString());
}

/** Native stake program — owns plain stake accounts (200 bytes), not pools. */
const NATIVE_STAKE_PROGRAM = new PublicKey(
  "Stake11111111111111111111111111111111111111"
);

/** Reads pool state: reserve, exchange rate, and the full validator set. */
export async function readPoolInfo(
  conn: Connection,
  poolAddress: PublicKey
): Promise<PoolInfo> {
  // Guard against a mis-set POOL_ADDRESS before decoding: getStakePoolAccount
  // blindly applies the (large) StakePool layout, so a wrong account throws a
  // cryptic buffer "offset out of range" error instead of something actionable.
  const acct = await conn.getAccountInfo(poolAddress, "confirmed");
  if (!acct) {
    throw new Error(`POOL_ADDRESS account not found: ${poolAddress.toBase58()}`);
  }
  if (acct.owner.equals(NATIVE_STAKE_PROGRAM)) {
    throw new Error(
      `POOL_ADDRESS ${poolAddress.toBase58()} is a native stake account ` +
        `(owner ${acct.owner.toBase58()}), not a Sanctum StakePool. Set ` +
        `POOL_ADDRESS to the pool's state account, or leave it unset.`
    );
  }

  let pool;
  try {
    pool = await getStakePoolAccount(conn, poolAddress);
  } catch (err) {
    throw new Error(
      `Failed to decode POOL_ADDRESS ${poolAddress.toBase58()} as a StakePool ` +
        `(owner ${acct.owner.toBase58()}, ${acct.data.length} bytes): ` +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }
  const data = pool.account.data;

  const totalLamports = toBig(data.totalLamports);
  const poolTokenSupply = toBig(data.poolTokenSupply);
  const exchangeRate =
    poolTokenSupply === 0n ? 1 : Number(totalLamports) / Number(poolTokenSupply);

  const vlAccount = await conn.getAccountInfo(data.validatorList, "confirmed");
  if (!vlAccount) {
    throw new Error(
      `Validator list account not found: ${data.validatorList.toBase58()}`
    );
  }
  const decoded = ValidatorListLayout.decode(vlAccount.data) as {
    validators: Array<{
      voteAccountAddress: PublicKey;
      activeStakeLamports: { toString(): string };
      transientStakeLamports: { toString(): string };
    }>;
  };

  const validators: PoolValidator[] = decoded.validators.map((v) => ({
    voteAccount: v.voteAccountAddress,
    activeStake: toBig(v.activeStakeLamports),
    transientStake: toBig(v.transientStakeLamports),
  }));

  return {
    reserve: data.reserveStake,
    exchangeRate,
    totalLamports,
    poolTokenSupply,
    validators,
  };
}

/**
 * Computes the target validator's share of stake: the pool's active stake on
 * that validator over the validator's total activated stake.
 */
export async function readPoolSnapshot(
  conn: Connection,
  poolAddress: PublicKey,
  voteAccount: PublicKey
): Promise<PoolSnapshot> {
  const info = await readPoolInfo(conn, poolAddress);

  const entry = info.validators.find((v) => v.voteAccount.equals(voteAccount));
  if (!entry) {
    throw new Error(
      `Vote account ${voteAccount.toBase58()} not found in pool validator list. ` +
        `Is the LST delegated to it yet?`
    );
  }
  const lstActiveStake = entry.activeStake;

  const voteAccounts = await conn.getVoteAccounts("confirmed");
  const all = [...voteAccounts.current, ...voteAccounts.delinquent];
  const match = all.find((v) => v.votePubkey === voteAccount.toBase58());
  if (!match) {
    throw new Error(
      `Vote account ${voteAccount.toBase58()} not found in getVoteAccounts.`
    );
  }
  const totalActiveStake = BigInt(match.activatedStake);

  if (lstActiveStake > totalActiveStake) {
    log.warn("lstActiveStake exceeds totalActiveStake — sources may be stale", {
      lstActiveStake,
      totalActiveStake,
    });
  }

  return {
    reserve: info.reserve,
    lstActiveStake,
    totalActiveStake,
    exchangeRate: info.exchangeRate,
  };
}
