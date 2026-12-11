// Chuẩn hoá Grafana Unified Alerting webhook sang Signal; payload lỗi luôn bị bỏ qua an toàn.

import type { Severity, Signal } from "../types.ts";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function severity(value: unknown): Severity {
  const normalized = asString(value)?.toLowerCase();
  if (normalized === "critical") return "critical";
  if (normalized === "warning" || normalized === "warn") return "warn";
  return "info";
}

/**
 * Parse payload Grafana. `now` được truyền vào để fallback của thời gian có thể test/replay xác định.
 */
export function parseGrafanaWebhook(body: unknown, now = Date.now()): Signal[] {
  const payload = asRecord(body);
  if (!payload || !Array.isArray(payload.alerts)) return [];

  const signals: Signal[] = [];
  for (const item of payload.alerts) {
    const alert = asRecord(item);
    if (!alert) continue;
    const labels = asRecord(alert.labels);
    if (!labels) continue;
    const alertname = asString(labels.alertname);
    const status = asString(alert.status)?.toLowerCase();
    if (!alertname || (status !== "firing" && status !== "resolved")) continue;

    const annotations = asRecord(alert.annotations);
    const startsAt = asString(alert.startsAt);
    const parsedTs = startsAt ? Date.parse(startsAt) : Number.NaN;
    signals.push({
      source: "grafana",
      kind: status === "firing" ? "alert.firing" : "alert.resolved",
      entity: `${alertname}:${asString(labels.instance) ?? "-"}`,
      title: asString(annotations?.summary) ?? alertname,
      detail: asString(annotations?.description),
      value: asString(alert.valueString),
      severity: severity(labels.severity),
      url: asString(alert.generatorURL),
      ts: Number.isFinite(parsedTs) ? parsedTs : now,
    });
  }
  return signals;
}
