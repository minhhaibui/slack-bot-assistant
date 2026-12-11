import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearConfigCache } from "./config.ts";
import { evaluate, revertEmission } from "./rules.ts";
import { emptyState, loadState, saveState, statePath } from "./store.ts";
import type { Rule, Signal } from "./types.ts";

let dir = "";
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

function setup(config: Record<string, unknown> = {}): void {
  dir = mkdtempSync("/tmp/signals-rules-");
  process.env.SIGNALS_STATE_PATH = join(dir, "signals-state.json");
  process.env.SIGNALS_CONFIG_PATH = join(dir, "signals.jsonc");
  writeFileSync(
    process.env.SIGNALS_CONFIG_PATH,
    JSON.stringify({ quietHours: { from: "00:00", to: "00:00", tz: "Asia/Ho_Chi_Minh" }, ...config })
  );
  clearConfigCache();
}

beforeEach(() => setup());
afterEach(() => {
  clearConfigCache();
  delete process.env.SIGNALS_STATE_PATH;
  delete process.env.SIGNALS_CONFIG_PATH;
  rmSync(dir, { recursive: true, force: true });
});

function signal(partial: Partial<Signal> = {}): Signal {
  return {
    source: "nexus",
    kind: "deal.stalled",
    entity: "deal-1",
    title: "Deal đang đứng",
    severity: "warn",
    ts: NOW,
    ...partial,
  };
}

function rule(partial: Partial<Rule> = {}): Rule {
  return {
    id: "deal-stalled",
    match: { source: "nexus", kind: "deal.stalled" },
    tier: "notify",
    cooldownMs: 0,
    ...partial,
  };
}

function writeConfig(config: Record<string, unknown>): void {
  writeFileSync(
    process.env.SIGNALS_CONFIG_PATH!,
    JSON.stringify({ quietHours: { from: "00:00", to: "00:00", tz: "Asia/Ho_Chi_Minh" }, ...config })
  );
  clearConfigCache();
}

test("no-rule", () => {
  expect(evaluate(signal(), [], NOW)).toEqual({ action: "dropped", reason: "no-rule" });
});

test("duplicate được kiểm tra trước cooldown", () => {
  const r = rule({ cooldownMs: 1_000_000 });
  expect(evaluate(signal(), [r], NOW).action).toBe("emitted");
  expect(evaluate(signal(), [r], NOW + 1)).toEqual({ action: "dropped", reason: "duplicate" });
});

test("cooldown dùng key source:kind:entity, khác idem key", () => {
  const r = rule({ cooldownMs: 1_000 });
  expect(evaluate(signal(), [r], NOW).action).toBe("emitted");
  expect(evaluate(signal({ ts: NOW + 3_600_000 }), [r], NOW + 10)).toEqual({ action: "dropped", reason: "cooldown" });
});

test("hai ngưỡng phải đồng thời đạt", () => {
  const r = rule({ minDeltaPct: 10, minDeltaAbs: 10 });
  expect(evaluate(signal({ deltaPct: 20, delta: 2 }), [r], NOW)).toEqual({ action: "dropped", reason: "below-threshold" });
});

test("quiet hours defer signal không critical", () => {
  writeConfig({ quietHours: { from: "22:00", to: "07:00", tz: "Asia/Ho_Chi_Minh" } });
  const quietNow = Date.UTC(2026, 0, 1, 16, 0, 0); // 23:00 ở Việt Nam
  expect(evaluate(signal({ ts: quietNow }), [rule()], quietNow)).toEqual({ action: "deferred", reason: "quiet-hours" });
});

test("critical bỏ qua quiet hours", () => {
  writeConfig({ quietHours: { from: "22:00", to: "07:00", tz: "Asia/Ho_Chi_Minh" } });
  const quietNow = Date.UTC(2026, 0, 1, 16, 0, 0);
  expect(evaluate(signal({ severity: "critical", ts: quietNow }), [rule()], quietNow).action).toBe("emitted");
});

test("escalate sau N lần", () => {
  const r = rule({ cooldownMs: 100, escalateAfter: 2 });
  expect(evaluate(signal(), [r], NOW)).toMatchObject({ action: "emitted", tier: "notify" });
  expect(evaluate(signal({ ts: NOW + 3_600_000 }), [r], NOW + 101)).toMatchObject({ action: "emitted", tier: "summarize" });
});

test("act hạ xuống summarize khi đã dùng 70% budget", () => {
  writeConfig({ budgets: { nexus: 100 }, tierCost: { act: 10, summarize: 5, notify: 0 } });
  const state = emptyState();
  state.budget.nexus = { day: "2026-01-01", spent: 70, exhaustedNotified: false };
  saveState(state, NOW, statePath());
  expect(evaluate(signal(), [rule({ tier: "act" })], NOW)).toMatchObject({ action: "emitted", tier: "summarize", degraded: true });
});

test("chạm 100% budget hạ về notify và báo lần đầu", () => {
  writeConfig({ budgets: { nexus: 100 }, tierCost: { act: 10, summarize: 5, notify: 0 } });
  const state = emptyState();
  state.budget.nexus = { day: "2026-01-01", spent: 100, exhaustedNotified: false };
  saveState(state, NOW, statePath());
  expect(evaluate(signal(), [rule({ tier: "act" })], NOW)).toMatchObject({ action: "emitted", tier: "notify", degraded: true, reason: "budget-exhausted" });
});

test("còn 5 token cuối thì vẫn xài summarize, không phí xuống notify", () => {
  // spent 95 / cap 100: act (10) không vừa nhưng summarize (5) vừa khít → phải dùng summarize.
  writeConfig({ budgets: { nexus: 100 }, tierCost: { act: 10, summarize: 5, notify: 0 } });
  const state = emptyState();
  state.budget.nexus = { day: "2026-01-01", spent: 95, exhaustedNotified: false };
  saveState(state, NOW, statePath());
  const out = evaluate(signal(), [rule({ tier: "act" })], NOW);
  expect(out).toMatchObject({ action: "emitted", tier: "summarize", degraded: true });
  expect(out).not.toMatchObject({ reason: "budget-exhausted" });
});

test("critical không bị hạ ở mốc 70%", () => {
  writeConfig({ budgets: { nexus: 100 }, tierCost: { act: 10, summarize: 5, notify: 0 } });
  const state = emptyState();
  state.budget.nexus = { day: "2026-01-01", spent: 70, exhaustedNotified: false };
  saveState(state, NOW, statePath());
  expect(evaluate(signal({ severity: "critical" }), [rule({ tier: "act" })], NOW)).toMatchObject({ action: "emitted", tier: "act", degraded: false });
});

test("budget reset khi qua ngày local mới", () => {
  writeConfig({ budgets: { nexus: 100 }, tierCost: { act: 60, summarize: 5, notify: 0 } });
  const nextDay = Date.UTC(2026, 0, 1, 17, 0, 0); // 00:00 ngày 02/01 ở Việt Nam
  const state = emptyState();
  state.budget.nexus = { day: "2026-01-01", spent: 95, exhaustedNotified: true };
  saveState(state, nextDay, statePath());
  expect(evaluate(signal({ ts: nextDay }), [rule({ tier: "act" })], nextDay)).toMatchObject({ action: "emitted", tier: "act", degraded: false });
});

test("streak reset sau hơn 3 lần cooldown", () => {
  const r = rule({ cooldownMs: 100, escalateAfter: 2 });
  expect(evaluate(signal(), [r], NOW)).toMatchObject({ tier: "notify" });
  expect(evaluate(signal({ ts: NOW + 3_600_000 }), [r], NOW + 301)).toMatchObject({ tier: "notify" });
});

// ── Hai lỗi budget phát hiện khi review 2026-08-13 ───────────────────────────

test("act không vừa trần thì hạ xuống summarize, không nhảy thẳng notify", () => {
  // spent 200k / cap 250k: act (60k) không vừa, nhưng summarize (5k) thì vừa.
  writeConfig({ budgets: { nexus: 250_000 }, tierCost: { notify: 0, summarize: 5_000, act: 60_000 } });
  const state = emptyState();
  state.budget.nexus = { day: "2026-01-01", spent: 200_000, exhaustedNotified: false };
  saveState(state, NOW);

  const out = evaluate(signal({ severity: "warn" }), [rule({ tier: "act" })], NOW);
  expect(out).toMatchObject({ action: "emitted", tier: "summarize", degraded: true });
});

test("cờ exhausted CHỈ bật khi ngân sách thật sự cạn, không bật sớm lúc act không vừa", () => {
  writeConfig({ budgets: { nexus: 250_000 }, tierCost: { notify: 0, summarize: 5_000, act: 60_000 } });
  const state = emptyState();
  state.budget.nexus = { day: "2026-01-01", spent: 200_000, exhaustedNotified: false };
  saveState(state, NOW);

  // 80% ngân sách: act không vừa → hạ tầng, NHƯNG chưa được coi là hết ngân sách.
  const first = evaluate(signal({ entity: "d1" }), [rule({ tier: "act" })], NOW);
  expect(first).not.toMatchObject({ reason: "budget-exhausted" });

  // Đẩy spent vượt trần rồi bắn tiếp → giờ mới được báo, và chỉ báo đúng 1 lần.
  const mid = loadState();
  mid.budget.nexus = { day: "2026-01-01", spent: 250_000, exhaustedNotified: false };
  saveState(mid, NOW);

  const second = evaluate(signal({ entity: "d2" }), [rule({ tier: "act" })], NOW + 1);
  expect(second).toMatchObject({ action: "emitted", tier: "notify", degraded: true, reason: "budget-exhausted" });

  const third = evaluate(signal({ entity: "d3" }), [rule({ tier: "act" })], NOW + 2);
  expect(third).not.toMatchObject({ reason: "budget-exhausted" });
});

test("notify khi đã vượt trần thì KHÔNG bị đánh dấu degraded (không có gì để hạ)", () => {
  writeConfig({ budgets: { nexus: 100 }, tierCost: { notify: 0, summarize: 5_000, act: 60_000 } });
  const state = emptyState();
  state.budget.nexus = { day: "2026-01-01", spent: 500, exhaustedNotified: true };
  saveState(state, NOW);

  const out = evaluate(signal(), [rule({ tier: "notify" })], NOW);
  expect(out).toMatchObject({ action: "emitted", tier: "notify", degraded: false });
});

// Regression 2026-08-13: post Slack lỗi mà không hoàn tác state = alert bị dedupe nuốt vĩnh viễn.
test("revertEmission trả state về đúng trạng thái trước khi phát", () => {
  const r = [rule({ tier: "act", cooldownMs: 60_000 })];
  writeConfig({ budgets: { nexus: 1_000 }, tierCost: { notify: 0, summarize: 5, act: 10 } });

  const first = evaluate(signal(), r, NOW);
  expect(first.action).toBe("emitted");
  const emission = (first as { emission?: any }).emission;
  expect(emission).toBeDefined();

  // Chưa hoàn tác: lần thứ hai bị chặn vì trùng.
  expect(evaluate(signal(), r, NOW + 1).action).toBe("dropped");

  revertEmission(emission, NOW + 2);

  // Đã hoàn tác: đúng signal đó gửi lại được, và ngân sách không bị tính hai lần.
  const retry = evaluate(signal(), r, NOW + 3);
  expect(retry.action).toBe("emitted");
  expect(loadState().budget.nexus.spent).toBe(10);
});

test("revertEmission khôi phục cờ exhausted về false, không nuốt cảnh báo lần sau", () => {
  writeConfig({ budgets: { nexus: 10 }, tierCost: { notify: 0, summarize: 5, act: 10 } });
  const state = emptyState();
  state.budget.nexus = { day: "2026-01-01", spent: 10, exhaustedNotified: false };
  saveState(state, NOW, statePath());

  const out = evaluate(signal(), [rule({ tier: "act" })], NOW);
  expect(out).toMatchObject({ reason: "budget-exhausted" });
  expect(loadState().budget.nexus.exhaustedNotified).toBe(true);

  revertEmission((out as { emission?: any }).emission, NOW + 1);
  expect(loadState().budget.nexus.exhaustedNotified).toBe(false);
});
