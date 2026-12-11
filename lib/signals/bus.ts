// Điểm vào duy nhất của signal bus: evaluate trước, rồi mới có tác động ra Slack.

import { CATALOG } from "./catalog.ts";
import { getConfig } from "./config.ts";
import { formatSignal } from "./format.ts";
import { evaluate, revertEmission } from "./rules.ts";
import { appendDeferred, loadState } from "./store.ts";
import type { Outcome, Rule, Signal } from "./types.ts";

type SignalPoster = (channel: string, text: string, blocks: unknown[]) => Promise<void>;

let posterOverride: SignalPoster | undefined;

/** Chỉ dùng trong test để không nạp credential hoặc gọi Slack thật. */
export function setSignalPosterForTesting(poster?: SignalPoster): void {
  posterOverride = poster;
}

async function postSignal(channel: string, text: string, blocks: unknown[]): Promise<void> {
  if (posterOverride) return posterOverride(channel, text, blocks);
  if (process.env.SIGNALS_DRY_RUN === "1") return;

  // Nạp trễ để dry-run/test không cần đọc file chứa Slack credential.
  // Phải là botPostBlocks: `botPost` chỉ gửi text nên nút "Mở" và link alert trong Block Kit
  // bị vứt đi im lặng — signal tới nơi mà không bấm sang được dashboard.
  const { botPostBlocks } = await import("../slack.ts");
  await botPostBlocks(channel, text, blocks);
}

function budgetExhaustedSignal(signal: Signal, now: number): Signal {
  const config = getConfig();
  const budget = loadState().budget[signal.source];
  const spent = budget?.spent ?? 0;
  const cap = config.budgets[signal.source];
  const ceiling = Number.isFinite(cap) ? String(cap) : "không giới hạn";

  return {
    source: "meta",
    kind: "budget_exhausted",
    entity: signal.source,
    title: `Ngân sách signal của ${signal.source} đã cạn`,
    detail: `Nguồn ${signal.source} đã tiêu ${spent}/${ceiling}. Tất cả signal từ nguồn này đã bị hạ về notify cho tới khi ngân sách reset.`,
    severity: "warn",
    ts: now,
  };
}

/**
 * Đánh giá và phát một signal. Lỗi mạng Slack bị cô lập để bus tiếp tục nhận signal mới.
 */
export async function emit(signal: Signal, rules: Rule[] = CATALOG, now = Date.now()): Promise<Outcome> {
  const outcome = evaluate(signal, rules, now);

  if (outcome.action === "dropped") return outcome;
  if (outcome.action === "deferred") {
    appendDeferred({ now, signal, reason: outcome.reason });
    return outcome;
  }

  const formatted = formatSignal(signal, outcome.tier, outcome.degraded);
  try {
    await postSignal(getConfig().channel, formatted.text, formatted.blocks);
  } catch (error) {
    console.error(`[signals] Không post được Slack: ${error instanceof Error ? error.message : String(error)}`);
    // Trả state về trước khi phát. Không hoàn tác thì lần Grafana retry cùng alert sẽ rơi vào
    // `duplicate` và alert biến mất luôn — với hệ cảnh báo, mất alert tệ hơn gửi trùng.
    if (outcome.emission) revertEmission(outcome.emission, now);
    return { action: "failed", reason: "post-failed" };
  }

  if (outcome.reason === "budget-exhausted") {
    await emit(budgetExhaustedSignal(signal, now), rules, now);
  }
  return outcome;
}
