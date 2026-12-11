// Chuyển signal thành Block Kit, đồng thời giữ fallback text không có Slack mrkdwn.

import { toMrkdwn } from "../format.ts";
import type { Signal, Tier } from "./types.ts";

const EMOJI = { info: "🔵", warn: "🟡", critical: "🔴" } as const;

// Giới hạn cứng của Slack: section block tối đa 3000 ký tự. Vượt là Slack trả `invalid_blocks`,
// post fail → alert mất. `annotations.summary` của Grafana không bị chặn độ dài nên đây là
// đường vào có thật, không phải giả định.
const SECTION_LIMIT = 3000;
const TITLE_LIMIT = 300;
const DETAIL_LIMIT = 500;

function clip(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function plain(value: string): string {
  return value
    .replace(/<([^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/[\*_~`]/g, "")
    .replace(/\[([^\]]+)]\(([^)]+)\)/g, "$1 ($2)");
}

function display(value: number | string | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

function signedPercent(value: number): string {
  return `${value >= 0 ? "+" : ""}${value}%`;
}

export function formatSignal(signal: Signal, tier: Tier, degraded: boolean): { text: string; blocks: unknown[] } {
  const title = clip(signal.title, TITLE_LIMIT);
  const heading = `${EMOJI[signal.severity]}${signal.bu ? ` [${signal.bu.toUpperCase()}]` : ""} ${toMrkdwn(title)}`;
  const plainHeading = `${EMOJI[signal.severity]}${signal.bu ? ` [${signal.bu.toUpperCase()}]` : ""} ${plain(title)}`;
  const hasMetric = signal.prev !== null && signal.prev !== undefined && signal.value !== undefined;
  const metric = hasMetric
    ? `${display(signal.prev)} → ${display(signal.value)}${typeof signal.deltaPct === "number" ? ` (${signedPercent(signal.deltaPct)})` : ""}`
    : "";
  const detail = signal.detail ? clip(signal.detail, DETAIL_LIMIT) : undefined;
  const lines = [heading, metric, detail ? toMrkdwn(detail) : "", degraded ? "_đã hạ tầng do chạm trần token_" : ""].filter(Boolean);
  const plainLines = [plainHeading, metric, detail ? plain(detail) : "", degraded ? "đã hạ tầng do chạm trần token" : ""].filter(Boolean);
  // Chốt chặn cuối: metric hay toMrkdwn vẫn có thể đội độ dài lên. Cắt ở đây thì không đường
  // nào lọt qua được giới hạn của Slack.
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: clip(lines.join("\n"), SECTION_LIMIT) } }];
  if (signal.url) blocks.push({ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Mở" }, url: signal.url }] });
  return { text: plainLines.join("\n"), blocks };
}
