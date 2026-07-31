# Monitoring the commission-return bot

The bot exposes Prometheus metrics; Grafana handles dashboards and paging.

**Why metrics rather than the bot sending its own alerts:** this bot's worst
failure is going quiet. It has already happened once — a crash on every tick
left six epochs unsettled and nobody noticed, because a process that has stopped
working cannot send you a message about it. Prometheus alerting inverts that:
Grafana notices the *absence* of success. `chainsol_bot_last_success_timestamp_seconds`
is the single most important series here.

## Enabling

Serving is on by default for the watcher loop (`npm start`). It binds to
localhost — expose it deliberately.

| Variable | Default | Notes |
|---|---|---|
| `METRICS_ENABLED` | `true` | Set `false` to disable the endpoint entirely. |
| `METRICS_PORT` | `9464` | |
| `METRICS_HOST` | `127.0.0.1` | Use `0.0.0.0` only behind a firewall or private network. |

```
GET /metrics   Prometheus exposition
GET /healthz   liveness probe, returns "ok"
```

`npm run once` does not serve metrics — a one-shot run has nothing to scrape.
If you move to cron-style execution, push to a Pushgateway instead.

## Scrape config

```yaml
# prometheus.yml
scrape_configs:
  - job_name: chainsol-bot
    scrape_interval: 30s
    static_configs:
      - targets: ["127.0.0.1:9464"]
        labels:
          env: production
```

## What is exported

**State**
| Metric | Meaning |
|---|---|
| `chainsol_bot_build_info` | Always 1; labels carry version, dry_run, mev_source |
| `chainsol_bot_dry_run` | 1 when transfers are suppressed |
| `chainsol_bot_current_epoch` | Solana epoch at the last tick |
| `chainsol_bot_last_processed_epoch` | Highest epoch settled |
| `chainsol_bot_last_success_timestamp_seconds` | **Alert on the age of this** |
| `chainsol_bot_last_tick_timestamp_seconds` | Last completed tick, success or not |

**Money**
| Metric | Meaning |
|---|---|
| `chainsol_bot_signer_balance_lamports` | Wallet refunds are paid from |
| `chainsol_bot_signer_min_balance_lamports` | Configured fee-buffer floor |
| `chainsol_bot_max_refund_lamports` | Configured per-epoch cap |
| `chainsol_bot_last_refund_lamports` | Refund for the last processed epoch |
| `chainsol_bot_refund_sent_lamports_total` | Cumulative lamports transferred |
| `chainsol_bot_refunds_sent_total` | Confirmed transfers |

Thresholds are exported as metrics on purpose, so alert rules compare against
the configuration actually in force instead of duplicating it in Grafana.

**Attribution**
`chainsol_bot_inflation_commission_lamports`, `chainsol_bot_mev_commission_lamports`,
`chainsol_bot_lst_attributable_lamports`, `chainsol_bot_stake_fraction`,
`chainsol_bot_exchange_rate`

**Health**
`chainsol_bot_epoch_outcome_total{outcome}`, `chainsol_bot_tick_failures_total`,
`chainsol_bot_transfer_failures_total`, `chainsol_bot_cap_breaches_total`,
`chainsol_bot_alerts_total{reason}`, `chainsol_bot_tick_duration_seconds`

Plus standard Node process metrics under the same `chainsol_bot_` prefix.

## Alert rules

```yaml
# alerts.yml
groups:
  - name: chainsol-bot
    rules:
      # The one that matters most. Epochs are ~2 days; three days without a
      # settlement means something is silently broken.
      - alert: ChainsolBotNotSettling
        expr: time() - chainsol_bot_last_success_timestamp_seconds > 259200
        for: 30m
        labels: { severity: critical }
        annotations:
          summary: "No epoch settled in over 3 days"
          description: "The bot is running but not completing epochs. Check logs for a repeating error."

      - alert: ChainsolBotDown
        expr: up{job="chainsol-bot"} == 0
        for: 10m
        labels: { severity: critical }
        annotations:
          summary: "Bot is not being scraped — process may be down"

      - alert: ChainsolBotEpochLag
        expr: chainsol_bot_current_epoch - chainsol_bot_last_processed_epoch > 2
        for: 6h
        labels: { severity: warning }
        annotations:
          summary: "Falling behind: {{ $value }} epochs unsettled"

      # Cannot pay at all — refunds are already failing.
      - alert: ChainsolBotSignerCannotPay
        expr: chainsol_bot_signer_balance_lamports < chainsol_bot_signer_min_balance_lamports
        for: 15m
        labels: { severity: critical }
        annotations:
          summary: "Signer below the fee-buffer floor; transfers will be refused"

      # Early warning with room to top up.
      - alert: ChainsolBotSignerFloatLow
        expr: chainsol_bot_signer_balance_lamports < chainsol_bot_signer_min_balance_lamports * 2
        for: 1h
        labels: { severity: warning }
        annotations:
          summary: "Signer float running low — top up"

      - alert: ChainsolBotCapBreach
        expr: increase(chainsol_bot_cap_breaches_total[1h]) > 0
        labels: { severity: critical }
        annotations:
          summary: "Refund exceeded MAX_REFUND_SOL and was aborted"
          description: "Deliberate safety stop. Verify the computed amount before raising the cap."

      - alert: ChainsolBotTransferFailed
        expr: increase(chainsol_bot_transfer_failures_total[1h]) > 0
        labels: { severity: critical }
        annotations:
          summary: "A refund transfer failed to send or confirm"

      # Catches a crash loop early, rather than after several missed epochs.
      - alert: ChainsolBotTickFailures
        expr: increase(chainsol_bot_tick_failures_total[15m]) > 3
        labels: { severity: warning }
        annotations:
          summary: "Ticks are failing repeatedly"

      - alert: ChainsolBotRefundNearCap
        expr: chainsol_bot_last_refund_lamports > chainsol_bot_max_refund_lamports * 0.8
        labels: { severity: warning }
        annotations:
          summary: "Refund is within 20% of the cap — raise the cap as TVL grows"
```

Note `ChainsolBotNotSettling` and `ChainsolBotDown` are complementary: the first
catches a running-but-broken bot, the second a dead one. You want both.

## Grafana

Import `grafana/chainsol-bot-dashboard.json` and point it at your Prometheus
data source. Attach the alert rules above to a notification channel there.

## Sanity check

```bash
curl -s localhost:9464/metrics | grep chainsol_bot_last_success_timestamp_seconds
```

Then confirm the alert fires as intended by stopping the bot and watching
`ChainsolBotDown` — cheaper than discovering the rule is wrong during an incident.
