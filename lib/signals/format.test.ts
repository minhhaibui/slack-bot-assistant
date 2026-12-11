import { expect, test } from "bun:test";
import { formatSignal } from "./format.ts";
import type { Signal } from "./types.ts";

test("formatSignal tạo fallback plain text và Block Kit đầy đủ", () => {
  const signal: Signal = {
    source: "nexus",
    kind: "deal.stalled",
    entity: "d-1",
    title: "**Deal A** đang đứng",
    detail: "x".repeat(600),
    prev: 10,
    value: 8,
    deltaPct: -20,
    severity: "warn",
    bu: "falcon",
    url: "https://example.com/deal/1",
    ts: 1,
  };
  const out = formatSignal(signal, "summarize", true);
  expect(out.text).toContain("🟡 [FALCON] Deal A đang đứng");
  expect(out.text).toContain("10 → 8 (-20%)");
  expect(out.text).not.toContain("**");
  expect((out.blocks[0] as any).text.text).toContain("_đã hạ tầng do chạm trần token_");
  expect((out.blocks[0] as any).text.text.length).toBeLessThanOrEqual(700);
  expect((out.blocks[1] as any).elements[0].url).toBe(signal.url);
});

// Regression 2026-08-13: summary dài của Grafana làm vỡ giới hạn 3000 ký tự của section block
// → Slack trả invalid_blocks → post fail → alert mất.
test("title và section không bao giờ vượt giới hạn của Slack", () => {
  const out = formatSignal(
    { source: "grafana", kind: "alert.firing", entity: "x", title: "A".repeat(5000), detail: "B".repeat(5000), severity: "critical", ts: 0 },
    "notify",
    false
  );
  const section = (out.blocks[0] as { text: { text: string } }).text.text;
  expect(section.length).toBeLessThanOrEqual(3000);
  expect(section).toContain("…");
});
