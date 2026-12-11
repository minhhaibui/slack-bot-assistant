// Bộ rule khởi đầu cho các nguồn đã được đấu trong Phase 1.

import type { Rule } from "./types.ts";

export const CATALOG: Rule[] = [
  {
    id: "grafana-alert",
    match: { source: "grafana", kind: "alert.firing" },
    tier: "notify",
    cooldownMs: 15 * 60 * 1000,
    escalateAfter: 3,
  },
  {
    id: "grafana-resolved",
    match: { source: "grafana", kind: "alert.resolved" },
    tier: "notify",
    cooldownMs: 0,
    ignoreQuietHours: true,
  },
  {
    id: "meta-budget",
    match: { source: "meta", kind: "budget_exhausted" },
    tier: "notify",
    cooldownMs: 12 * 60 * 60 * 1000,
  },
  {
    id: "meta-deadman",
    match: { source: "meta", kind: "bus_stale" },
    tier: "notify",
    cooldownMs: 30 * 60 * 1000,
    ignoreQuietHours: true,
  },
];
