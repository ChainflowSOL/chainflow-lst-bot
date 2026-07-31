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
 * Operational alert — a condition a human should look at.
 *
 * Paging is driven by Prometheus/Grafana rather than a webhook from here: the
 * bot's worst failure is going quiet, and a process that has stopped cannot
 * send its own alert. This increments a counter and logs; Grafana decides who
 * gets woken. See docs/monitoring.md.
 */
export function alert(msg: string, fields?: Record<string, unknown>) {
  emit("error", `ALERT: ${msg}`, fields);
  // Imported lazily so the logger stays dependency-free at module load.
  void import("./metrics")
    .then((m) => m.alerts.inc({ reason: slug(msg) }))
    .catch(() => {});
}

/** Stable, low-cardinality label from an alert message. */
function slug(msg: string): string {
  return msg
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 60);
}
