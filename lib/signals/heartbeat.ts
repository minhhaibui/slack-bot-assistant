// Heartbeat tách file state chính để watchdog có thể đọc mà không đụng rule engine.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { statePath } from "./store.ts";

export interface Heartbeat {
  at: number;
  pid: number;
  host: string;
}

export function heartbeatPath(path = statePath()): string {
  return join(dirname(path), "heartbeat.json");
}

/** Ghi heartbeat nguyên tử để watcher không bao giờ đọc phải JSON dở dang. */
export function touchHeartbeat(now = Date.now(), path = heartbeatPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  const heartbeat: Heartbeat = { at: now, pid: process.pid, host: hostname() };
  const temp = join(dirname(path), `.${now}.${process.pid}.heartbeat.tmp`);
  writeFileSync(temp, JSON.stringify(heartbeat, null, 2));
  renameSync(temp, path);
}

/** File hỏng hoặc thiếu được xem là không có heartbeat, không được làm watcher chết theo. */
export function readHeartbeat(path = heartbeatPath()): Heartbeat | null {
  if (!existsSync(path)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const raw = value as Partial<Heartbeat>;
    return typeof raw.at === "number" && typeof raw.pid === "number" && typeof raw.host === "string" ? raw as Heartbeat : null;
  } catch {
    return null;
  }
}
