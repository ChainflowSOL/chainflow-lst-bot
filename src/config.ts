import { PublicKey } from "@solana/web3.js";
import * as dotenv from "dotenv";

dotenv.config();

/**
 * Static, known-at-design-time constants.
 * These are confirmed parameters for the Chainflow validator and Sanctum.
 * Verify the pubkeys against on-chain data before running on mainnet.
 */
export const CONSTANTS = {
  // --- Chainflow validator ---
  CHAINFLOW_IDENTITY: new PublicKey(
    "2mMGsb5uy1Q4Dvezr8HK2E8SJoChcb2X7b61tJPaVHHd"
  ),
  CHAINFLOW_VOTE_ACCOUNT: new PublicKey(
    "CAf8jfgqhia5VNrEF4A7Y9VLD3numMq9DVSceq7cPhNY"
  ),
  // Published rates. NOTE: the bot does not use these to compute the refund —
  // it reads the *actual* commission earned on-chain. They are kept for
  // reference, sanity checks, and logging.
  INFLATION_COMMISSION_PCT: 5,
  MEV_COMMISSION_PCT: 10,

  // --- Sanctum / SPL stake pool programs (reference) ---
  SANCTUM_SPL_PROGRAM: new PublicKey(
    "SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY"
  ),
  SANCTUM_SPL_MULTI_PROGRAM: new PublicKey(
    "SPMBzsVUuoHA4Jm6KunbsotaahvVikZs1JyTW6iJvbn"
  ),
};

export const LAMPORTS_PER_SOL = 1_000_000_000n;

function required(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v;
}

function optional(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

function asBool(v: string): boolean {
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

function solToLamports(sol: string): bigint {
  // Parse a decimal SOL string into integer lamports without float drift.
  const [whole, frac = ""] = sol.trim().split(".");
  const fracPadded = (frac + "000000000").slice(0, 9);
  return BigInt(whole || "0") * LAMPORTS_PER_SOL + BigInt(fracPadded || "0");
}

export interface Config {
  rpcUrl: string;
  dryRun: boolean;

  /** The Sanctum StakePool account address for the Chainflow LST. Null until set. */
  poolAddress: PublicKey | null;

  /**
   * Validator whose commission we attribute to the LST. Defaults to Chainflow.
   * Override via VALIDATOR_VOTE_ACCOUNT only to test against a different pool.
   */
  validatorVoteAccount: PublicKey;

  /** Wallet that receives Chainflow's MEV commission (Jito tip-distribution recipient). */
  mevCommissionDestination: PublicKey | null;

  /** Which MEV reader to use. See src/readers/mev.ts. */
  mevSource: "balance-delta" | "jito-api" | "manual";
  /** For mevSource=manual / dry-run testing: hardcode the MEV commission (in SOL). */
  mevManualSol: bigint | null;
  /**
   * Base URL of Jito's rewards API (used by mevSource=jito-api). The reader
   * queries this by the validator vote account + epoch — it does NOT need the
   * MEV destination address. Default: Jito's mainnet "Kobe" endpoint.
   */
  jitoApiUrl: string;

  /** Fraction of LST-attributable commission to return, in basis points (10000 = 100%). */
  returnBps: bigint;

  /** Hard safety cap: abort + alert if a single epoch's computed refund exceeds this. */
  maxRefundLamports: bigint;
  /** Never let the signer balance drop below this floor (fee buffer). */
  minSignerBalanceLamports: bigint;
  /**
   * Warn (alert) each tick when the signer's balance falls below this. For the
   * self-funded (Model A) signer: a heads-up to top up BEFORE a transfer fails.
   * Should be set comfortably above minSignerBalanceLamports.
   */
  lowBalanceAlertLamports: bigint;

  /** Signer secret key (base58 or JSON array). Required only when dryRun=false. */
  signerSecret: string | null;

  /** Ignore epochs strictly before this (e.g. the epoch the LST went live). 0 = no floor. */
  startEpoch: number;

  pollIntervalMs: number;
  /** Minimum minutes into a new epoch before attempting to process the prior one. */
  minEpochAgeMinutes: number;

  /** Expose a Prometheus /metrics endpoint (watcher loop only, not --once). */
  metricsEnabled: boolean;
  metricsPort: number;
  /** Bind address. Defaults to localhost — expose deliberately. */
  metricsHost: string;

  ledgerPath: string;
}

export function loadConfig(): Config {
  const dryRun = asBool(optional("DRY_RUN", "true"));

  // POOL_ADDRESS is optional so the service/probe can boot before the LST
  // exists; the main loop no-ops until it's set.
  const poolRaw = optional("POOL_ADDRESS", "");
  const poolAddress = poolRaw ? new PublicKey(poolRaw) : null;

  const voteOverride = optional("VALIDATOR_VOTE_ACCOUNT", "");
  const validatorVoteAccount = voteOverride
    ? new PublicKey(voteOverride)
    : CONSTANTS.CHAINFLOW_VOTE_ACCOUNT;

  const mevDestRaw = optional("MEV_COMMISSION_DESTINATION", "");
  const mevCommissionDestination = mevDestRaw
    ? new PublicKey(mevDestRaw)
    : null;

  const mevManualRaw = optional("MEV_MANUAL_SOL", "");

  return {
    rpcUrl: required("SOLANA_RPC_URL"),
    dryRun,
    poolAddress,
    validatorVoteAccount,
    mevCommissionDestination,
    mevSource: optional("MEV_SOURCE", "jito-api") as Config["mevSource"],
    mevManualSol: mevManualRaw ? solToLamports(mevManualRaw) : null,
    jitoApiUrl: optional("JITO_API_URL", "https://kobe.mainnet.jito.network"),
    returnBps: BigInt(optional("RETURN_BPS", "10000")),
    maxRefundLamports: solToLamports(required("MAX_REFUND_SOL")),
    minSignerBalanceLamports: solToLamports(optional("MIN_SIGNER_BALANCE_SOL", "0.5")),
    lowBalanceAlertLamports: solToLamports(optional("LOW_BALANCE_ALERT_SOL", "1")),
    signerSecret: optional("SIGNER_SECRET_KEY", "") || null,
    startEpoch: parseInt(optional("START_EPOCH", "0"), 10),
    pollIntervalMs: parseInt(optional("POLL_INTERVAL_MS", "60000"), 10),
    minEpochAgeMinutes: parseInt(optional("MIN_EPOCH_AGE_MINUTES", "180"), 10),
    metricsEnabled: asBool(optional("METRICS_ENABLED", "true")),
    metricsPort: parseInt(optional("METRICS_PORT", "9464"), 10),
    metricsHost: optional("METRICS_HOST", "127.0.0.1"),
    ledgerPath: optional("LEDGER_PATH", "./data/ledger.json"),
  };
}
