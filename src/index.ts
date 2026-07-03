import { loadConfig } from "./config";
import { makeConnection, getEpochInfo, minutesIntoEpoch } from "./solana";
import { Ledger } from "./ledger";
import { runEpoch } from "./runEpoch";
import { checkSignerFloat } from "./signer";
import { log } from "./logger";

async function tick(): Promise<void> {
  const config = loadConfig();
  const conn = makeConnection(config.rpcUrl);
  const ledger = new Ledger(config.ledgerPath);

  const epochInfo = await getEpochInfo(conn);
  const currentEpoch = epochInfo.epoch;
  const targetEpoch = currentEpoch - 1; // settle the epoch that just closed
  const ageMin = minutesIntoEpoch(epochInfo);

  log.info("Tick", {
    currentEpoch,
    targetEpoch,
    minutesIntoEpoch: Math.round(ageMin),
    dryRun: config.dryRun,
  });

  // Proactively warn (Model A) if the self-funded signer float is running low,
  // regardless of whether this epoch has a refund to send.
  await checkSignerFloat(conn, config);

  // Coarse gate: give partitioned inflation + Jito's merkle root time to land.
  // The readers still confirm true readiness and will defer if it's too early.
  if (ageMin < config.minEpochAgeMinutes && !ledger.isProcessed(targetEpoch)) {
    log.info("Too early in epoch; waiting for rewards to finalize", {
      minutesIntoEpoch: Math.round(ageMin),
      threshold: config.minEpochAgeMinutes,
    });
    return;
  }

  const outcome = await runEpoch(conn, config, ledger, targetEpoch);
  log.info("Epoch outcome", { targetEpoch, outcome });
}

async function main(): Promise<void> {
  const once = process.argv.includes("--once");
  const config = loadConfig();

  if (once) {
    await tick();
    return;
  }

  log.info("Starting watcher loop", { pollIntervalMs: config.pollIntervalMs });
  // Long-running loop. Each tick reloads config and is fully idempotent.
  for (;;) {
    try {
      await tick();
    } catch (err) {
      log.error("Tick failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await new Promise((r) => setTimeout(r, config.pollIntervalMs));
  }
}

main().catch((err) => {
  log.error("Fatal", {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
