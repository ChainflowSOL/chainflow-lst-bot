type Level = "debug" | "info" | "warn" | "error";

function emit(level: Level, msg: string, fields?: Record<string, unknown>) {
  const line = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(fields ?? {}),
  };
  // Structured single-line JSON; easy to ship to any log aggregator.
  const out = level === "error" || level === "warn" ? console.error : console.log;
  out(JSON.stringify(line, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

export const log = {
  debug: (msg: string, f?: Record<string, unknown>) => emit("debug", msg, f),
  info: (msg: string, f?: Record<string, unknown>) => emit("info", msg, f),
  warn: (msg: string, f?: Record<string, unknown>) => emit("warn", msg, f),
  error: (msg: string, f?: Record<string, unknown>) => emit("error", msg, f),
};

/**
 * Operational alert. Wire this to PagerDuty / Slack / a webhook for production.
 * Anything that calls alert() is a condition a human should look at.
 */
export function alert(msg: string, fields?: Record<string, unknown>) {
  emit("error", `ALERT: ${msg}`, fields);
  // TODO: forward to your paging/notification channel.
}
