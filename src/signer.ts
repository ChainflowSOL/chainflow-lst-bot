import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { Config } from "./config";
import { getBalanceLamports } from "./solana";
import { log, alert } from "./logger";
import * as metrics from "./metrics";

export function loadSigner(secret: string): Keypair {
  const trimmed = secret.trim();
  if (trimmed.startsWith("[")) {
    // JSON array of bytes (e.g. solana-keygen output).
    const bytes = Uint8Array.from(JSON.parse(trimmed) as number[]);
    return Keypair.fromSecretKey(bytes);
  }
  // Base58-encoded secret key.
  return Keypair.fromSecretKey(bs58.decode(trimmed));
}

export interface TransferResult {
  signature: string | null;
  sent: boolean;
}

function sol(lamports: bigint): number {
  return Number(lamports) / 1e9;
}

/**
 * Read-only float check for the self-funded (Model A) signer. Warns via alert()
 * when the wallet is running low, so an operator can top it up BEFORE a refund
 * transfer fails on the fee-buffer guard. No-op in dry-run or with no signer.
 */
export async function checkSignerFloat(
  conn: Connection,
  config: Config
): Promise<void> {
  if (config.dryRun || !config.signerSecret) return;

  let signer: Keypair;
  try {
    signer = loadSigner(config.signerSecret);
  } catch (err) {
    alert("Signer key failed to load", {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const balance = await getBalanceLamports(conn, signer.publicKey);
  metrics.signerBalance.set(Number(balance));
  const fields = {
    signer: signer.publicKey.toBase58(),
    balanceSol: sol(balance),
    lowThresholdSol: sol(config.lowBalanceAlertLamports),
    minBufferSol: sol(config.minSignerBalanceLamports),
  };
  if (balance < config.lowBalanceAlertLamports) {
    alert("Signer float low — top up soon to avoid failed refunds", fields);
  } else {
    log.info("Signer float ok", fields);
  }
}

/**
 * Transfer `lamports` from the signer to the pool reserve. In dry-run, nothing
 * is sent. Guards the signer's fee-buffer floor before sending.
 */
export async function transferToReserve(
  conn: Connection,
  config: Config,
  reserve: PublicKey,
  lamports: bigint
): Promise<TransferResult> {
  if (config.dryRun) {
    return { signature: null, sent: false };
  }
  if (!config.signerSecret) {
    throw new Error("DRY_RUN=false but SIGNER_SECRET_KEY is not set.");
  }

  const signer = loadSigner(config.signerSecret);
  const balance = await getBalanceLamports(conn, signer.publicKey);

  if (balance < lamports + config.minSignerBalanceLamports) {
    throw new Error(
      `Signer balance too low: have ${balance}, need ${lamports} + ` +
        `${config.minSignerBalanceLamports} buffer (signer ${signer.publicKey.toBase58()}).`
    );
  }

  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: signer.publicKey,
      toPubkey: reserve,
      lamports, // web3.js accepts bigint
    })
  );

  const signature = await sendAndConfirmTransaction(conn, tx, [signer], {
    commitment: "confirmed",
  });
  return { signature, sent: true };
}
