import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emit, setSignalPosterForTesting } from "./bus.ts";
import { clearConfigCache } from "./config.ts";
import { deferredPath } from "./store.ts";
import type { Rule, Signal } from "./types.ts";

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
let directory = "";

function signal(partial: Partial<Signal> = {}): Signal {
  return {
    source: "grafana",
    kind: "alert.firing",
    entity: "HighCPU:vm131",
    title: "CPU cao",
    severity: "warn",
    ts: NOW,
    ...partial,
  };
}

function rule(partial: Partial<Rule> = {}): Rule {
  return {
    id: "test-rule",
    match: { source: "grafana", kind: "alert.firing" },
    tier: "notify",
    cooldownMs: 0,
    ...partial,
  };
}

beforeEach(() => {
  directory = mkdtempSync("/tmp/signals-bus-");
  process.env.SIGNALS_STATE_PATH = join(directory, "signals-state.json");
  process.env.SIGNALS_CONFIG_PATH = join(directory, "signals.jsonc");
  writeFileSync(process.env.SIGNALS_CONFIG_PATH, JSON.stringify({ channel: "C-test", quietHours: { from: "00:00", to: "00:00", tz: "Asia/Ho_Chi_Minh" } }));
  clearConfigCache();
});

afterEach(() => {
  setSignalPosterForTesting();
  clearConfigCache();
  delete process.env.SIGNALS_STATE_PATH;
  delete process.env.SIGNALS_CONFIG_PATH;
  rmSync(directory, { recursive: true, force: true });
});

test("dropped không gọi Slack", async () => {
  let calls = 0;
  setSignalPosterForTesting(async () => {
    calls++;
  });
  await expect(emit(signal(), [], NOW)).resolves.toEqual({ action: "dropped", reason: "no-rule" });
  expect(calls).toBe(0);
});

test("emitted post Slack bằng poster đã inject", async () => {
  const posted: Array<{ channel: string; text: string }> = [];
  setSignalPosterForTesting(async (channel, text) => {
    posted.push({ channel, text });
  });
  await expect(emit(signal(), [rule()], NOW)).resolves.toMatchObject({ action: "emitted", tier: "notify" });
  expect(posted).toHaveLength(1);
  expect(posted[0].channel).toBe("C-test");
  expect(posted[0].text).toContain("CPU cao");
});

test("lỗi Slack: emit không throw, trả failed thay vì emitted", async () => {
  setSignalPosterForTesting(async () => {
    throw new Error("mạng lỗi");
  });
  // Trả "emitted" khi chưa gửi được là nói dối caller — server sẽ đếm nhầm vào `emitted`.
  await expect(emit(signal(), [rule()], NOW)).resolves.toEqual({ action: "failed", reason: "post-failed" });
});

test("lỗi Slack rồi retry: signal y hệt vẫn gửi lại được, không bị dedupe nuốt", async () => {
  setSignalPosterForTesting(async () => {
    throw new Error("mạng lỗi");
  });
  await expect(emit(signal(), [rule()], NOW)).resolves.toEqual({ action: "failed", reason: "post-failed" });

  // Grafana retry cùng alert. Nếu state không được hoàn tác thì đây sẽ là `dropped: duplicate`
  // và cảnh báo mất luôn — đúng kịch bản tệ nhất của một hệ alerting.
  const posted: Array<{ text: string }> = [];
  setSignalPosterForTesting(async (_channel, text) => {
    posted.push({ text });
  });
  await expect(emit(signal(), [rule()], NOW + 1_000)).resolves.toMatchObject({ action: "emitted" });
  expect(posted).toHaveLength(1);
});

test("deferred được ghi vào file JSONL riêng", async () => {
  writeFileSync(process.env.SIGNALS_CONFIG_PATH!, JSON.stringify({ quietHours: { from: "22:00", to: "07:00", tz: "Asia/Ho_Chi_Minh" } }));
  clearConfigCache();
  const quietNow = Date.UTC(2026, 0, 1, 16, 0, 0);
  await expect(emit(signal({ ts: quietNow }), [rule()], quietNow)).resolves.toEqual({ action: "deferred", reason: "quiet-hours" });
  const log = deferredPath(process.env.SIGNALS_STATE_PATH);
  expect(existsSync(log)).toBe(true);
  expect(JSON.parse(readFileSync(log, "utf-8")).reason).toBe("quiet-hours");
});

test("budget-exhausted phát thêm meta signal có nguồn và trần", async () => {
  writeFileSync(
    process.env.SIGNALS_CONFIG_PATH!,
    JSON.stringify({ channel: "C-test", quietHours: { from: "00:00", to: "00:00", tz: "Asia/Ho_Chi_Minh" }, budgets: { grafana: 0 } })
  );
  clearConfigCache();
  const posted: string[] = [];
  setSignalPosterForTesting(async (_channel, text) => {
    posted.push(text);
  });
  const metaRule: Rule = {
    id: "meta-budget",
    match: { source: "meta", kind: "budget_exhausted" },
    tier: "notify",
    cooldownMs: 12 * 60 * 60 * 1000,
  };

  await expect(emit(signal(), [rule(), metaRule], NOW)).resolves.toMatchObject({ action: "emitted", reason: "budget-exhausted" });
  expect(posted).toHaveLength(2);
  expect(posted[1]).toContain("grafana đã tiêu 0/0");
});
