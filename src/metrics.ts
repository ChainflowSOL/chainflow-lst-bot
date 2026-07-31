import * as http from "http";
import { Registry, Counter, Gauge, Histogram, collectDefaultMetrics } from "prom-client";

/**
 * Prometheus instrumentation.
 *
 * The bot is a long-lived poll loop, so it exposes a scrape endpoint rather
 * than pushing. Metrics are named so the important alerts can be written as
 * plain expressions — see docs/monitoring.md.
 *
 * The single most important series is `lastSuccessTimestamp`: an epoch that
 * silently stops settling is this bot's worst failure mode, and it is invisible
 * in per-tick logs. Alert on its age, not on error counts.
 */
export const registry = new Registry();
registry.setDefaultLabels({ service: "chainsol-commission-bot" });
collectDefaultMetrics({ register: registry, prefix: "chainsol_bot_" });

const P = "chainsol_bot_";

/* ---------------------------------------------------------------- state --- */

export const buildInfo = new Gauge({
  name: `${P}build_info`,
  help: "Always 1. Labels carry the running configuration.",
  labelNames: ["version", "dry_run", "mev_source"] as const,
  registers: [registry],
});

export const dryRun = new Gauge({
  name: `${P}dry_run`,
  help: "1 when the bot is in dry-run and will not send transfers.",
  registers: [registry],
});

export const currentEpoch = new Gauge({
  name: `${P}current_epoch`,
  help: "Solana epoch as of the last tick.",
  registers: [registry],
});

export const lastProcessedEpoch = new Gauge({
  name: `${P}last_processed_epoch`,
  help: "Most recent epoch the bot has settled (sent or dry-run recorded).",
  registers: [registry],
});

export const lastSuccessTimestamp = new Gauge({
  name: `${P}last_success_timestamp_seconds`,
  help: "Unix time of the last successfully settled epoch. Alert on its age.",
  registers: [registry],
});

export const lastTickTimestamp = new Gauge({
  name: `${P}last_tick_timestamp_seconds`,
  help: "Unix time of the last completed tick, successful or not.",
  registers: [registry],
});

/* --------------------------------------------------------------- money --- */

export const signerBalance = new Gauge({
  name: `${P}signer_balance_lamports`,
  help: "Balance of the wallet refunds are paid from.",
  registers: [registry],
});

export const signerMinBalance = new Gauge({
  name: `${P}signer_min_balance_lamports`,
  help: "Configured fee-buffer floor, so alerts can compare against it.",
  registers: [registry],
});

export const maxRefund = new Gauge({
  name: `${P}max_refund_lamports`,
  help: "Configured per-epoch safety cap, so alerts can compare against it.",
  registers: [registry],
});

export const lastRefund = new Gauge({
  name: `${P}last_refund_lamports`,
  help: "Refund computed for the most recently processed epoch.",
  registers: [registry],
});

export const refundSentTotal = new Counter({
  name: `${P}refund_sent_lamports_total`,
  help: "Cumulative lamports actually transferred to the pool reserve.",
  registers: [registry],
});

export const refundsSentTotal = new Counter({
  name: `${P}refunds_sent_total`,
  help: "Number of refund transfers confirmed on chain.",
  registers: [registry],
});

/* ---------------------------------------------------------- attribution --- */

export const inflationCommission = new Gauge({
  name: `${P}inflation_commission_lamports`,
  help: "Validator-wide inflation commission for the last processed epoch.",
  registers: [registry],
});

export const mevCommission = new Gauge({
  name: `${P}mev_commission_lamports`,
  help: "Validator-wide MEV commission for the last processed epoch.",
  registers: [registry],
});

export const lstAttributable = new Gauge({
  name: `${P}lst_attributable_lamports`,
  help: "chainSOL's share of commission for the last processed epoch.",
  registers: [registry],
});

export const stakeFraction = new Gauge({
  name: `${P}stake_fraction`,
  help: "chainSOL's share of validator stake used for attribution.",
  registers: [registry],
});

export const exchangeRate = new Gauge({
  name: `${P}exchange_rate`,
  help: "SOL per chainSOL observed at the last processed epoch.",
  registers: [registry],
});

/* -------------------------------------------------------------- health --- */

export const epochOutcomes = new Counter({
  name: `${P}epoch_outcome_total`,
  help: "Outcomes returned by runEpoch, by kind.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const tickFailures = new Counter({
  name: `${P}tick_failures_total`,
  help: "Ticks that threw before completing.",
  registers: [registry],
});

export const transferFailures = new Counter({
  name: `${P}transfer_failures_total`,
  help: "Refund transfers that failed to send or confirm.",
  registers: [registry],
});

export const capBreaches = new Counter({
  name: `${P}cap_breaches_total`,
  help: "Epochs aborted because the refund exceeded MAX_REFUND_SOL.",
  registers: [registry],
});

export const alerts = new Counter({
  name: `${P}alerts_total`,
  help: "Operator alerts raised, by reason.",
  labelNames: ["reason"] as const,
  registers: [registry],
});

export const tickDuration = new Histogram({
  name: `${P}tick_duration_seconds`,
  help: "Wall time of a full tick.",
  buckets: [0.5, 1, 2, 5, 10, 20, 30, 60, 120],
  registers: [registry],
});

/* -------------------------------------------------------------- server --- */

let server: http.Server | null = null;

/**
 * Serves /metrics for Prometheus to scrape, plus /healthz for liveness checks.
 * Binds to localhost by default — expose it deliberately, not accidentally.
 */
export function startMetricsServer(
  port: number,
  host: string,
  onReady: (addr: string) => void,
  onError: (err: Error) => void
): void {
  if (server) return;

  server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    if (url.startsWith("/metrics")) {
      registry
        .metrics()
        .then((body) => {
          res.writeHead(200, { "content-type": registry.contentType });
          res.end(body);
        })
        .catch((err: Error) => {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(err.message);
        });
      return;
    }
    if (url.startsWith("/healthz")) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  server.on("error", onError);
  server.listen(port, host, () => onReady(`http://${host}:${port}/metrics`));
}

export function stopMetricsServer(): void {
  server?.close();
  server = null;
}
