import {
  Connection,
  EpochInfo,
  PublicKey,
} from "@solana/web3.js";

export function makeConnection(rpcUrl: string): Connection {
  return new Connection(rpcUrl, "confirmed");
}

export async function getEpochInfo(conn: Connection): Promise<EpochInfo> {
  return conn.getEpochInfo();
}

export async function getBalanceLamports(
  conn: Connection,
  account: PublicKey
): Promise<bigint> {
  const lamports = await conn.getBalance(account, "confirmed");
  return BigInt(lamports);
}

/**
 * Estimated wall-clock minutes since the current epoch began, derived from
 * slot index and a nominal slot time. Used only as a coarse readiness gate;
 * actual readiness is confirmed by the reward readers themselves.
 */
export function minutesIntoEpoch(epoch: EpochInfo, slotMs = 400): number {
  return (epoch.slotIndex * slotMs) / 1000 / 60;
}
