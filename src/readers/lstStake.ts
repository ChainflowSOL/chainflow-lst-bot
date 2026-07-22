import { Connection, PublicKey } from "@solana/web3.js";

/** A native stake account is 200 bytes; its rent reserve is never delegated. */
const STAKE_ACCOUNT_SIZE = 200;

export interface LstEpochStake {
  /** False until the epoch's inflation rewards have been distributed. */
  ready: boolean;
  /** Net inflation reward the pool's stake earned in the epoch (post-commission). */
  lstReward: bigint;
  /** Validator commission %, as it stood for that epoch (read from the reward). */
  commissionPct: number;
  /**
   * Stake that was actually delegated and earning during the epoch, with the
   * rent-exempt reserve excluded. Audit/logging only — the refund math uses the
   * reward directly.
   */
  lstEffectiveStake: bigint;
  stakeAccount: PublicKey;
}

/**
 * The pool's validator stake account: PDA of [voteAccount, poolAddress] under
 * whichever stake-pool program owns the pool.
 */
export async function findValidatorStakeAccount(
  conn: Connection,
  poolAddress: PublicKey,
  voteAccount: PublicKey
): Promise<PublicKey> {
  const pool = await conn.getAccountInfo(poolAddress, "confirmed");
  if (!pool) {
    throw new Error(`Pool account not found: ${poolAddress.toBase58()}`);
  }
  const [vsa] = PublicKey.findProgramAddressSync(
    [voteAccount.toBuffer(), poolAddress.toBuffer()],
    pool.owner
  );
  return vsa;
}

/**
 * Reads what the pool's stake ACTUALLY earned in `epoch`, straight from that
 * epoch's inflation reward.
 *
 * This is the temporally-correct basis for attributing commission. Reading
 * today's validator-list balance instead would attribute commission to stake
 * that wasn't delegated during the epoch (e.g. a deposit that landed after the
 * epoch closed), causing a large over-refund. Rewards are paid only on stake
 * that was actually delegated and active during the epoch, and only on the
 * delegated amount — never on the account's rent reserve.
 */
export async function readLstEpochStake(
  conn: Connection,
  poolAddress: PublicKey,
  voteAccount: PublicKey,
  epoch: number
): Promise<LstEpochStake> {
  const stakeAccount = await findValidatorStakeAccount(
    conn,
    poolAddress,
    voteAccount
  );
  const acct = await conn.getAccountInfo(stakeAccount, "confirmed");
  if (!acct) {
    throw new Error(
      `Pool validator stake account not found: ${stakeAccount.toBase58()}. ` +
        `Is the LST delegated to ${voteAccount.toBase58()} yet?`
    );
  }

  const reward = (await conn.getInflationReward([stakeAccount], epoch))[0];
  if (!reward) {
    return {
      ready: false,
      lstReward: 0n,
      commissionPct: 0,
      lstEffectiveStake: 0n,
      stakeAccount,
    };
  }

  // The reward's own `commission` field is the epoch-accurate rate, but many
  // RPC providers (incl. the public endpoint and Helius) leave it null. Fall
  // back to the vote account's current commission — reliable, and correct as
  // long as the rate is stable across the epoch. Never fail the whole run over
  // a missing optional field.
  let commissionPct: number;
  if (reward.commission !== undefined && reward.commission !== null) {
    commissionPct = reward.commission;
  } else {
    const fallback = await getVoteCommission(conn, voteAccount);
    if (fallback === null) {
      throw new Error(
        `Could not determine commission for epoch ${epoch}: reward had no ` +
          `commission field and vote account ${voteAccount.toBase58()} is unreadable.`
      );
    }
    commissionPct = fallback;
  }

  const rent = BigInt(
    await conn.getMinimumBalanceForRentExemption(STAKE_ACCOUNT_SIZE)
  );
  const amount = BigInt(reward.amount);
  const post = BigInt(reward.postBalance);
  // Balance before the reward, minus the undelegated rent reserve.
  const effective = post - amount - rent;

  return {
    ready: true,
    lstReward: amount,
    commissionPct,
    lstEffectiveStake: effective > 0n ? effective : 0n,
    stakeAccount,
  };
}

/**
 * Current validator commission % read straight from the vote account state.
 * Reliable across RPC providers (unlike getInflationReward's commission field).
 */
export async function getVoteCommission(
  conn: Connection,
  voteAccount: PublicKey
): Promise<number | null> {
  const info = await conn.getParsedAccountInfo(voteAccount, "confirmed");
  const data = info.value?.data;
  if (data && typeof data === "object" && "parsed" in data) {
    const c = (data as { parsed: { info?: { commission?: number } } }).parsed
      ?.info?.commission;
    return typeof c === "number" ? c : null;
  }
  return null;
}
