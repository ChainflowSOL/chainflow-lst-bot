import { loadConfig } from "./config";
import { makeConnection, getEpochInfo, minutesIntoEpoch } from "./solana";
import { Ledger } from "./ledger";
import { runEpoch } from "./runEpoch";
import { checkSignerFloat } from "./signer";
import { log } from "./logger";
import * as m from "./metrics";

async function tick(): Promise<void> {
  const endTimer = m.tickDuration.startTimer();
  const config = loadConfig();
  const conn = makeConnection(config.rpcUrl);
  const ledger = new Ledger(config.ledgerPath);

  // Publish configuration as metrics so alert rules can compare against the
  // thresholds actually in force, rather than hard-coding them in Grafana.
  m.dryRun.set(config.dryRun ? 1 : 0);
  m.signerMinBalance.set(Number(config.minSignerBalanceLamports));
  m.maxRefund.set(Number(config.maxRefundLamports));

  const epochInfo = await getEpochInfo(conn);
  const currentEpoch = epochInfo.epoch;
  const targetEpoch = currentEpoch - 1; // settle the epoch that just closed
  const ageMin = minutesIntoEpoch(epochInfo);
  m.currentEpoch.set(currentEpoch);

  log.info("Tick", {
    currentEpoch,
    targetEpoch,
    minutesIntoEpoch: Math.round(ageMin),
    dryRun: config.dryRun,
  });

  // Proactively warn (Model A) if the self-funded signer float is running low,
  // regardless of whether this epoch has a refund to send.
  await checkSignerFloat(conn, config);

  // Surface how far behind we are even when nothing is processed this tick, so
  // a stalled bot is visible without waiting for a settlement to happen.
  const lastDone = ledger.lastProcessedEpoch();
  if (lastDone !== null) m.lastProcessedEpoch.set(lastDone);

  // Coarse gate: give partitioned inflation + Jito's merkle root time to land.
  // The readers still confirm true readiness and will defer if it's too early.
  if (ageMin < config.minEpochAgeMinutes && !ledger.isProcessed(targetEpoch)) {
    log.info("Too early in epoch; waiting for rewards to finalize", {
      minutesIntoEpoch: Math.round(ageMin),
      threshold: config.minEpochAgeMinutes,
    });
    endTimer();
    m.lastTickTimestamp.set(Date.now() / 1000);
    return;
  }

  const outcome = await runEpoch(conn, config, ledger, targetEpoch);
  m.epochOutcomes.inc({ outcome });

  if (outcome === "processed" || outcome === "already-processed") {
    m.lastSuccessTimestamp.set(Date.now() / 1000);
    const done = ledger.lastProcessedEpoch();
    if (done !== null) m.lastProcessedEpoch.set(done);
  }

  endTimer();
  m.lastTickTimestamp.set(Date.now() / 1000);
  log.info("Epoch outcome", { targetEpoch, outcome });
}

async function main(): Promise<void> {
  const once = process.argv.includes("--once");
  const config = loadConfig();

  m.buildInfo.set(
    {
      version: process.env.npm_package_version ?? "dev",
      dry_run: String(config.dryRun),
      mev_source: config.mevSource,
    },
    1
  );

  if (once) {
    // One-shot runs have nothing to scrape. Push to a Pushgateway here if you
    // ever move to cron-style execution.
    await tick();
    return;
  }

  if (config.metricsEnabled) {
    m.startMetricsServer(
      config.metricsPort,
      config.metricsHost,
      (addr) => log.info("Metrics endpoint listening", { addr }),
      (err) => log.error("Metrics server error", { error: err.message })
    );
  }

  log.info("Starting watcher loop", { pollIntervalMs: config.pollIntervalMs });
  // Long-running loop. Each tick reloads config and is fully idempotent.
  for (;;) {
    try {
      await tick();
    } catch (err) {
      m.tickFailures.inc();
      m.lastTickTimestamp.set(Date.now() / 1000);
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
