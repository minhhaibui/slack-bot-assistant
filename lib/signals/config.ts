// Đọc cấu hình signal bus. Không để lỗi cấu hình làm daemon dừng chạy.

import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Rule, Source, Tier } from "./types.ts";

export interface QuietHours {
  from: string;
  to: string;
  tz: string;
}

export interface BudgetStateConfig {
  [source: string]: number;
}

export interface SignalsConfig {
  channel: string;
  quietHours: QuietHours;
  budgets: Record<Source, number>;
  tierCost: Record<Tier, number>;
  overrides: Record<string, Partial<Omit<Rule, "id" | "match">>>;
}

const DEFAULT_CONFIG: SignalsConfig = {
  channel: "C0BQRF8EPLY",
  quietHours: { from: "22:00", to: "07:00", tz: "Asia/Ho_Chi_Minh" },
  budgets: {
    nexus: 250000,
    grafana: 50000,
    slack: 100000,
    crisp: 50000,
    "shopify-rank": 50000,
    gitlab: 50000,
    meta: 10000,
  },
  tierCost: { notify: 0, summarize: 5000, act: 60000 },
  overrides: {},
};

interface CacheEntry {
  mtimeMs: number | null;
  config: SignalsConfig;
}

const cache = new Map<string, CacheEntry>();

export function defaultConfig(): SignalsConfig {
  // Trả bản sao để caller không vô tình sửa default dùng chung.
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as SignalsConfig;
}

export function configPath(): string {
  return process.env.SIGNALS_CONFIG_PATH || resolve(process.cwd(), "config", "signals.jsonc");
}

/** Bỏ comment JSONC nhưng giữ nguyên mọi chuỗi JSON, kể cả https://... */
export function stripJsonComments(input: string): string {
  return input.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (part) =>
    part.startsWith('"') ? part : ""
  );
}

/** Bỏ dấu phẩy thừa trước } hoặc ]. Chuỗi JSON luôn được giữ nguyên. */
export function stripTrailingCommas(input: string): string {
  return input.replace(/"(?:\\.|[^"\\])*"|,\s*([}\]])/g, (part, closing) =>
    part.startsWith('"') ? part : closing
  );
}

export function parseJsonc(input: string): unknown {
  return JSON.parse(stripTrailingCommas(stripJsonComments(input)));
}

function normalizeConfig(value: unknown): SignalsConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("config phải là object");
  const raw = value as Partial<SignalsConfig>;
  const base = defaultConfig();
  return {
    channel: typeof raw.channel === "string" ? raw.channel : base.channel,
    quietHours: { ...base.quietHours, ...(raw.quietHours ?? {}) },
    budgets: { ...base.budgets, ...(raw.budgets ?? {}) },
    tierCost: { ...base.tierCost, ...(raw.tierCost ?? {}) },
    overrides: raw.overrides && typeof raw.overrides === "object" ? raw.overrides : {},
  };
}

/** Đọc lại khi mtime thay đổi; thiếu/hỏng thì dùng default và chỉ cảnh báo stderr. */
export function getConfig(path = configPath()): SignalsConfig {
  const fullPath = resolve(path);
  const mtimeMs = existsSync(fullPath) ? statSync(fullPath).mtimeMs : null;
  const previous = cache.get(fullPath);
  if (previous && previous.mtimeMs === mtimeMs) return previous.config;

  let config: SignalsConfig;
  try {
    if (mtimeMs === null) throw new Error("không tìm thấy file");
    config = normalizeConfig(parseJsonc(readFileSync(fullPath, "utf-8")));
  } catch (error) {
    console.error(`[signals] Không đọc được config ${fullPath}: ${error instanceof Error ? error.message : String(error)}. Dùng default.`);
    config = defaultConfig();
  }
  cache.set(fullPath, { mtimeMs, config });
  return config;
}

/** Chỉ phục vụ test hoặc tiến trình cần bỏ cache sau khi thay biến môi trường. */
export function clearConfigCache(): void {
  cache.clear();
}

function localParts(now: number, tz: string): Record<string, string> {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return Object.fromEntries(formatter.formatToParts(new Date(now)).filter((p) => p.type !== "literal").map((p) => [p.type, p.value]));
}

/** Ngày lịch tại timezone cấu hình, dùng để reset ngân sách. */
export function dayInTimeZone(now: number, tz: string): string {
  const parts = localParts(now, tz);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function minutes(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return -1;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour >= 0 && hour < 24 && minute >= 0 && minute < 60 ? hour * 60 + minute : -1;
}

/** Kiểm tra quiet hours bằng đồng hồ của timezone cấu hình, kể cả khoảng qua nửa đêm. */
export function isQuietHours(now: number, quietHours: QuietHours): boolean {
  const from = minutes(quietHours.from);
  const to = minutes(quietHours.to);
  if (from < 0 || to < 0 || from === to) return false;
  const parts = localParts(now, quietHours.tz);
  const current = Number(parts.hour) * 60 + Number(parts.minute);
  return from < to ? current >= from && current < to : current >= from || current < to;
}
