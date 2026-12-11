export type Bu = "falcon" | "solar" | "starlink" | "tesla" | "xteam";
export type Tier = "notify" | "summarize" | "act";
export type Severity = "info" | "warn" | "critical";
export type Source = "nexus" | "slack" | "shopify-rank" | "grafana" | "crisp" | "gitlab" | "meta";

/** Một sự kiện thô đã chuẩn hoá, trước khi qua rule engine. */
export interface Signal {
  source: Source;
  kind: string;
  entity: string;
  title: string;
  detail?: string;
  value?: number | string;
  prev?: number | string | null;
  delta?: number | null;
  deltaPct?: number | null;
  severity: Severity;
  bu?: Bu;
  url?: string;
  ts: number;
}

export interface Rule {
  id: string;
  match: { source: Source; kind: string };
  tier: Tier;
  minDeltaPct?: number;
  minDeltaAbs?: number;
  cooldownMs: number;
  dedupeWindowMs?: number;
  escalateAfter?: number;
  ignoreQuietHours?: boolean;
}

/**
 * Ảnh chụp state TRƯỚC khi `evaluate` ghi, đủ để hoàn tác nếu gửi Slack thất bại.
 * Không có nó thì một lần Slack lỗi = alert bị dedupe nuốt vĩnh viễn: lần retry sau
 * của Grafana rơi vào `duplicate` và không bao giờ tới nơi. Với hệ cảnh báo, mất alert
 * tệ hơn nhiều so với gửi trùng — nên ưu tiên at-least-once.
 */
export interface Emission {
  key: string;
  idem: string;
  source: Source;
  cost: number;
  day: string;
  prevFired?: number;
  prevStreak: number;
  prevSpent: number;
  prevExhausted: boolean;
}

export type Outcome =
  | { action: "emitted"; tier: Tier; degraded: boolean; reason?: string; emission?: Emission }
  | { action: "dropped"; reason: "duplicate" | "cooldown" | "below-threshold" | "no-rule" }
  | { action: "deferred"; reason: "quiet-hours" }
  | { action: "failed"; reason: "post-failed" };
