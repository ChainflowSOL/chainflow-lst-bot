import { PublicKey } from "@solana/web3.js";
import * as dotenv from "dotenv";
import { CONSTANTS, LAMPORTS_PER_SOL } from "./config";
import { makeConnection, getEpochInfo, minutesIntoEpoch } from "./solana";
import { readInflationCommission } from "./readers/inflation";
import { readLstEpochStake } from "./readers/lstStake";
import { readPoolInfo } from "./readers/pool";

dotenv.config();

function sol(lamports: bigint): string {
  return (Number(lamports) / Number(LAMPORTS_PER_SOL)).toFixed(6);
}

/**
 * Read-only diagnostic. No transfers, no ledger writes, no signer needed.
 *
 *   SOLANA_RPC_URL=<rpc> npm run probe [epoch]
 *
 * Optionally set POOL_ADDRESS (and VALIDATOR_VOTE_ACCOUNT to override Chainflow)
 * to also inspect a pool's reserve, exchange rate, and stake fraction.
 */
async function main(): Promise<void> {
  const rpcUrl = process.env.SOLANA_RPC_URL;
  if (!rpcUrl) throw new Error("Set SOLANA_RPC_URL.");

  const voteAccount = process.env.VALIDATOR_VOTE_ACCOUNT
    ? new PublicKey(process.env.VALIDATOR_VOTE_ACCOUNT)
    : CONSTANTS.CHAINFLOW_VOTE_ACCOUNT;

  const conn = makeConnection(rpcUrl);

  const epochInfo = await getEpochInfo(conn);
  const targetEpoch = process.argv[2]
    ? parseInt(process.argv[2], 10)
    : epochInfo.epoch - 1;

  console.log("=".repeat(60));
  console.log(`current epoch:        ${epochInfo.epoch}`);
  console.log(`minutes into epoch:   ${Math.round(minutesIntoEpoch(epochInfo))}`);
  console.log(`probing vote account: ${voteAccount.toBase58()}`);
  console.log(`target epoch:         ${targetEpoch}`);
  console.log("=".repeat(60));

  // --- Inflation commission (the load-bearing check) ---
  const inflation = await readInflationCommission(conn, voteAccount, targetEpoch);
  if (inflation.ready) {
    console.log(`[inflation] commission for epoch ${targetEpoch}: ${sol(inflation.amount)} SOL`);
  } else {
    console.log(
      `[inflation] epoch ${targetEpoch} not distributed yet (or your RPC ` +
        `doesn't return vote-account rewards — try a known older epoch).`
    );
  }

  // --- Total validator stake ---
  const voteAccounts = await conn.getVoteAccounts("confirmed");
  const match = [...voteAccounts.current, ...voteAccounts.delinquent].find(
    (v) => v.votePubkey === voteAccount.toBase58()
  );
  if (match) {
    console.log(`[stake]     total activated stake: ${sol(BigInt(match.activatedStake))} SOL`);
  } else {
    console.log(`[stake]     vote account not found in getVoteAccounts.`);
  }

  // --- Pool (optional) ---
  const poolRaw = process.env.POOL_ADDRESS;
  if (!poolRaw) {
    console.log("\n[pool]      POOL_ADDRESS not set — skipping pool checks.");
    return;
  }

  const pool = await readPoolInfo(conn, new PublicKey(poolRaw));
  console.log("\n" + "-".repeat(60));
  console.log(`[pool]      reserve:        ${pool.reserve.toBase58()}`);
  console.log(`[pool]      exchange rate:  ${pool.exchangeRate.toFixed(9)} SOL/LST`);
  console.log(`[pool]      validators:     ${pool.validators.length}`);

  const entry = pool.validators.find((v) => v.voteAccount.equals(voteAccount));
  if (entry) {
    console.log(
      `[pool]      LST stake on this validator (TODAY, incl. rent): ${sol(entry.activeStake)} SOL`
    );

    // Temporally-correct attribution for the target epoch: what the pool's
    // stake actually earned then, not what it holds now.
    const lst = await readLstEpochStake(
      conn,
      new PublicKey(poolRaw),
      voteAccount,
      targetEpoch
    );
    console.log(`[epoch ${targetEpoch}] pool stake account: ${lst.stakeAccount.toBase58()}`);
    if (!lst.ready) {
      console.log(`[epoch ${targetEpoch}] rewards not distributed yet — cannot attribute.`);
    } else {
      const c = BigInt(lst.commissionPct);
      console.log(
        `[epoch ${targetEpoch}] delegated & earning THEN: ${sol(lst.lstEffectiveStake)} SOL ` +
          `(commission ${lst.commissionPct}%)`
      );
      console.log(`[epoch ${targetEpoch}] pool stake net reward: ${lst.lstReward} lamports`);
      if (inflation.ready && c > 0n && c < 100n) {
        const inflLst = (lst.lstReward * c) / (100n - c);
        console.log(
          `[epoch ${targetEpoch}] -> inflation commission owed to LST: ${inflLst} lamports ` +
            `(${sol(inflLst)} SOL)`
        );
        const num = lst.lstReward * c;
        const den = inflation.amount * (100n - c);
        console.log(
          `[epoch ${targetEpoch}] -> stake fraction (reward-derived): ${(Number(num) / Number(den)).toExponential(4)}`
        );
      }
    }
  } else {
    console.log(`\n[pool]      ${voteAccount.toBase58()} is NOT in this pool.`);
    console.log(`[pool]      Validators present (top 8 by active stake):`);
    [...pool.validators]
      .sort((a, b) => (b.activeStake > a.activeStake ? 1 : b.activeStake < a.activeStake ? -1 : 0))
      .slice(0, 8)
      .forEach((v) =>
        console.log(`              ${v.voteAccount.toBase58()}  ${sol(v.activeStake)} SOL`)
      );
    console.log(
      `[pool]      To exercise the full flow, set VALIDATOR_VOTE_ACCOUNT to one of these.`
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
