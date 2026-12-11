// Lưu state signal bus bằng JSON thuần để Node daemon và Bun jobs dùng chung được.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface SignalState {
  version: number;
  lastFired: Record<string, number>;
  streak: Record<string, number>;
  budget: Record<string, { day: string; spent: number; exhaustedNotified: boolean }>;
  seen: Record<string, number>;
}

export function emptyState(): SignalState {
  return { version: 1, lastFired: {}, streak: {}, budget: {}, seen: {} };
}

export function statePath(): string {
  return process.env.SIGNALS_STATE_PATH || resolve(process.cwd(), "data", "signals-state.json");
}

export function emittedPath(path = statePath()): string {
  return join(dirname(path), "signals-emitted.jsonl");
}

/** Nhật ký các signal bị hoãn trong quiet hours để digest sau này có thể gom lại. */
export function deferredPath(path = statePath()): string {
  return join(dirname(path), "signals-deferred.jsonl");
}

function normalize(value: unknown): SignalState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyState();
  const raw = value as Partial<SignalState>;
  return {
    version: typeof raw.version === "number" ? raw.version : 1,
    lastFired: raw.lastFired && typeof raw.lastFired === "object" ? raw.lastFired : {},
    streak: raw.streak && typeof raw.streak === "object" ? raw.streak : {},
    budget: raw.budget && typeof raw.budget === "object" ? raw.budget : {},
    seen: raw.seen && typeof raw.seen === "object" ? raw.seen : {},
  };
}

export function loadState(path = statePath()): SignalState {
  if (!existsSync(path)) return emptyState();
  try {
    return normalize(JSON.parse(readFileSync(path, "utf-8")));
  } catch {
    console.error(`[signals] Không đọc được state ${path}; khởi tạo state trống.`);
    return emptyState();
  }
}

/** Giữ state không phình khi bus chạy lâu ngày. */
export function prune(state: SignalState, now: number): void {
  const seenBefore = now - 48 * 60 * 60 * 1000;
  const firedBefore = now - 30 * 24 * 60 * 60 * 1000;
  for (const [key, ts] of Object.entries(state.seen)) if (ts < seenBefore) delete state.seen[key];
  for (const [key, ts] of Object.entries(state.lastFired)) {
    if (ts < firedBefore) {
      delete state.lastFired[key];
      delete state.streak[key];
    }
  }
}

/** Ghi nguyên tử: file tạm cùng thư mục rồi rename, tránh JSON nửa chừng khi process bị dừng. */
export function saveState(state: SignalState, now: number, path = statePath()): void {
  prune(state, now);
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${now}.${process.pid}.signals.tmp`);
  writeFileSync(temp, JSON.stringify(state, null, 2));
  renameSync(temp, path);
}

/** Nhật ký append-only cho các signal thực sự đã phát. */
export function appendEmitted(record: unknown, path = emittedPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(record) + "\n");
}

/** Nhật ký append-only cho signal bị defer, tách riêng khỏi các signal đã phát. */
export function appendDeferred(record: unknown, path = deferredPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(record) + "\n");
}
