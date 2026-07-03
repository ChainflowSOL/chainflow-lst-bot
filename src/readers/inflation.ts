import { Connection, PublicKey } from "@solana/web3.js";

export interface InflationCommission {
  /** Commission lamports credited to the vote account for the epoch. */
  amount: bigint;
  /** False if the epoch's inflation rewards haven't been distributed yet. */
  ready: boolean;
}

/**
 * For a *vote account*, getInflationReward returns the commission the validator
 * earned that epoch (its cut of every delegator's inflation reward). Returns
 * null per-address until that epoch's partitioned rewards have been distributed.
 *
 * Validate once against a known historical epoch on your RPC provider — a few
 * providers don't populate vote-account rewards, in which case switch to a
 * provider that does (or derive from block rewards).
 */
export async function readInflationCommission(
  conn: Connection,
  voteAccount: PublicKey,
  epoch: number
): Promise<InflationCommission> {
  const rewards = await conn.getInflationReward([voteAccount], epoch);
  const reward = rewards[0];
  if (!reward) {
    return { amount: 0n, ready: false };
  }
  return { amount: BigInt(reward.amount), ready: true };
}
