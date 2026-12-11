// Lịch nhắc lặp theo giờ cố định (data/recurring.json, gitignored). Chỉ heartbeat đọc/ghi.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { loadConfig } from "./config.ts";

const PATH = `${loadConfig().paths.dataDir}/recurring.json`;
// Heartbeat chạy 5' một lần; quá cửa sổ này mà chưa gửi (máy tắt, ngoài giờ) thì bỏ lượt đó, không nhắc bù.
const SEND_WINDOW_MS = 30 * 60 * 1000;

export interface Recurring {
  id: string; // `${channel}:${ts}` của tin giao lịch
  channel: string;
  threadTs: string;
  content: string;
  times: string[]; // "HH:MM"
  days: number[]; // Date.getDay(): 0=CN ... 6=T7
  notifyAll: boolean;
  active: boolean;
  lastSent: Record<string, string>; // time → "YYYY-MM-DD" đã gửi
  createdAt: string;
  tipTopic?: string; // có thì mỗi lượt nhắc kèm 1 mẹo về chủ đề này
  recentTips?: string[]; // mẹo đã gửi gần đây, để không lặp
}

export function loadRecurring(): Record<string, Recurring> {
  if (!existsSync(PATH)) return {};
  try {
    return JSON.parse(readFileSync(PATH, "utf-8"));
  } catch {
    return {};
  }
}

export function saveRecurring(all: Record<string, Recurring>): void {
  mkdirSync(dirname(PATH), { recursive: true });
  writeFileSync(PATH, JSON.stringify(all, null, 2));
}

function dayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Các mốc giờ tới lượt gửi lúc `now` (đúng ngày, đã qua giờ, còn trong cửa sổ, hôm nay chưa gửi). */
export function dueTimes(r: Recurring, now: Date): string[] {
  if (!r.active || !r.days.includes(now.getDay())) return [];
  const today = dayKey(now);
  return r.times.filter((t) => {
    const [h, m] = t.split(":").map(Number);
    const slot = new Date(now);
    slot.setHours(h, m, 0, 0);
    const late = now.getTime() - slot.getTime();
    return late >= 0 && late < SEND_WINDOW_MS && r.lastSent[t] !== today;
  });
}

export function markSent(r: Recurring, time: string, now: Date): void {
  r.lastSent[time] = dayKey(now);
}

const DAY_LABEL = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
export function scheduleLabel(r: Pick<Recurring, "times" | "days">): string {
  const days = r.days.length === 5 && [1, 2, 3, 4, 5].every((d) => r.days.includes(d))
    ? "T2–T6"
    : r.days.map((d) => DAY_LABEL[d]).join(", ");
  return `${days} lúc ${r.times.join(", ")}`;
}
