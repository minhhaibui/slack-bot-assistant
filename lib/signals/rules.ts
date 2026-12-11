// Rule engine đồng bộ; thời gian luôn được truyền vào để test và replay xác định.

import { createHash } from "node:crypto";
import { dayInTimeZone, getConfig, isQuietHours } from "./config.ts";
import { appendEmitted, loadState, saveState } from "./store.ts";
import type { Emission, Outcome, Rule, Signal, Tier } from "./types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const TIER_ORDER: Tier[] = ["notify", "summarize", "act"];

export function idemKey(signal: Signal, bucketMs = 3_600_000): string {
  const input = `${signal.source}:${signal.entity}:${signal.kind}:${Math.floor(signal.ts / bucketMs)}`;
  return createHash("sha1").update(input).digest("hex").slice(0, 16);
}

function nextTier(tier: Tier): Tier {
  return TIER_ORDER[Math.min(TIER_ORDER.indexOf(tier) + 1, TIER_ORDER.length - 1)];
}

function prevTier(tier: Tier): Tier {
  return TIER_ORDER[Math.max(TIER_ORDER.indexOf(tier) - 1, 0)];
}

/** Đánh giá và chỉ ghi state khi signal thật sự được phát. */
export function evaluate(signal: Signal, rules: Rule[], now: number): Outcome {
  const baseRule = rules.find((rule) => rule.match.source === signal.source && rule.match.kind === signal.kind);
  if (!baseRule) return { action: "dropped", reason: "no-rule" };

  const config = getConfig();
  const override = config.overrides[baseRule.id] ?? {};
  const rule: Rule = { ...baseRule, ...override, id: baseRule.id, match: baseRule.match };
  const state = loadState();
  const key = `${signal.source}:${signal.kind}:${signal.entity}`;
  const idempotency = idemKey(signal);
  const seenAt = state.seen[idempotency];
  const dedupeWindowMs = rule.dedupeWindowMs ?? DAY_MS;

  if (seenAt !== undefined && now - seenAt < dedupeWindowMs) return { action: "dropped", reason: "duplicate" };
  if (state.lastFired[key] !== undefined && now - state.lastFired[key] < rule.cooldownMs)
    return { action: "dropped", reason: "cooldown" };

  const pctMisses = rule.minDeltaPct !== undefined && Math.abs(signal.deltaPct ?? 0) < rule.minDeltaPct;
  const absMisses = rule.minDeltaAbs !== undefined && Math.abs(signal.delta ?? 0) < rule.minDeltaAbs;
  if (pctMisses || absMisses) return { action: "dropped", reason: "below-threshold" };

  if (isQuietHours(now, config.quietHours) && signal.severity !== "critical" && !rule.ignoreQuietHours)
    return { action: "deferred", reason: "quiet-hours" };

  const previousFired = state.lastFired[key];
  if (previousFired !== undefined && now - previousFired > rule.cooldownMs * 3) state.streak[key] = 0;
  const nextStreak = (state.streak[key] ?? 0) + 1;
  let tier = rule.tier;
  if (rule.escalateAfter !== undefined && nextStreak >= rule.escalateAfter) tier = nextTier(tier);

  const day = dayInTimeZone(now, config.quietHours.tz);
  let budget = state.budget[signal.source];
  if (!budget || budget.day !== day) budget = { day, spent: 0, exhaustedNotified: false };
  state.budget[signal.source] = budget;
  const cap = config.budgets[signal.source] ?? Number.POSITIVE_INFINITY;
  let degraded = false;
  let reason: string | undefined;

  const exhausted = budget.spent >= cap;
  // Chụp TRƯỚC khi khối bên dưới có thể bật cờ — chụp sau thì revert khôi phục nhầm `true`
  // và cảnh báo "hết ngân sách" bị nuốt vĩnh viễn.
  const prevExhausted = budget.exhaustedNotified;

  // Quy tắc mềm 70%: `act` quá đắt khi ngân sách đã cạn 2/3. `critical` được miễn.
  if (budget.spent >= cap * 0.7 && tier === "act" && signal.severity !== "critical") {
    tier = "summarize";
    degraded = true;
  }
  // Hạ DẦN cho tới khi vừa trần, không nhảy thẳng xuống `notify`: ở mức 80% ngân sách thì
  // một `act` không vừa nhưng `summarize` vẫn vừa — nhảy cóc là vứt đi giá trị còn dùng được.
  // Trần cứng áp cho cả `critical`: cap mà thủng được thì không còn là cap.
  while (tier !== "notify" && budget.spent + config.tierCost[tier] > cap) {
    tier = prevTier(tier);
    degraded = true;
  }
  // Chỉ báo "hết ngân sách" khi ngân sách THẬT SỰ hết. Bật cờ này lúc mới 80% (chỉ vì một
  // signal `act` không vừa) sẽ nuốt mất cảnh báo lúc cạn thật — đúng cái quy tắc 3 cấm.
  if (exhausted && !budget.exhaustedNotified) {
    budget.exhaustedNotified = true;
    reason = "budget-exhausted";
  }

  const emission: Emission = {
    key,
    idem: idempotency,
    source: signal.source,
    cost: config.tierCost[tier],
    day,
    prevFired: state.lastFired[key],
    prevStreak: state.streak[key] ?? 0,
    prevSpent: budget.spent,
    prevExhausted,
  };

  state.seen[idempotency] = now;
  state.lastFired[key] = now;
  state.streak[key] = nextStreak;
  budget.spent += config.tierCost[tier];
  saveState(state, now);
  appendEmitted({ now, signal, tier, degraded, reason });
  return { action: "emitted", tier, degraded, ...(reason ? { reason } : {}), emission };
}

/**
 * Hoàn tác một lần phát khi gửi Slack thất bại, để lần retry kế tiếp không bị coi là trùng.
 * Cố ý KHÔNG xoá dòng trong `signals-emitted.jsonl`: đó là nhật ký append-only ghi lại
 * "đã quyết định phát", còn việc gửi hỏng là sự kiện khác — xoá đi là mất dấu vết sự cố.
 */
export function revertEmission(emission: Emission, now: number): void {
  const state = loadState();
  delete state.seen[emission.idem];
  if (emission.prevFired === undefined) delete state.lastFired[emission.key];
  else state.lastFired[emission.key] = emission.prevFired;
  if (emission.prevStreak === 0) delete state.streak[emission.key];
  else state.streak[emission.key] = emission.prevStreak;

  const budget = state.budget[emission.source];
  if (budget && budget.day === emission.day) {
    budget.spent = emission.prevSpent;
    budget.exhaustedNotified = emission.prevExhausted;
  }
  saveState(state, now);
}
