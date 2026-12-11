#!/usr/bin/env bun
// Watchdog chạy độc lập với signal bus; chỉ báo lặp lại sau 30 phút khi bus vẫn chết.

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfig } from "../lib/signals/config.ts";
import { statePath } from "../lib/signals/store.ts";

const REMINDER_MS = 30 * 60 * 1000;

interface DeadmanState {
  staleSince: number;
  lastAlertAt: number;
}

function deadmanStatePath(): string {
  return join(dirname(statePath()), "deadman-state.json");
}

function readState(path = deadmanStatePath()): DeadmanState | null {
  if (!existsSync(path)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const raw = value as Partial<DeadmanState>;
    return typeof raw.staleSince === "number" && typeof raw.lastAlertAt === "number" ? raw as DeadmanState : null;
  } catch {
    return null;
  }
}

function saveState(state: DeadmanState, path = deadmanStatePath()): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${state.lastAlertAt}.${process.pid}.deadman.tmp`);
  writeFileSync(temp, JSON.stringify(state, null, 2));
  renameSync(temp, path);
}

function clearState(path = deadmanStatePath()): void {
  if (!existsSync(path)) return;
  // File này chỉ thuộc riêng dead-man cron; xóa khi phục hồi để lần chết kế tiếp báo ngay.
  unlinkSync(path);
}

async function post(text: string): Promise<void> {
  if (process.env.SIGNALS_DRY_RUN === "1") return;
  const { botPost } = await import("../lib/slack.ts");
  await botPost(getConfig().channel, text);
}

async function health(url: string): Promise<{ lastSignalAt: number | null } | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const lastSignalAt = (body as { lastSignalAt?: unknown }).lastSignalAt;
    return typeof lastSignalAt === "number" ? { lastSignalAt } : { lastSignalAt: null };
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const url = process.env.SIGNAL_HEALTH_URL ?? "http://127.0.0.1:8787/health";
  const staleMs = Number(process.env.SIGNAL_STALE_MS ?? 900_000);
  const now = Date.now();
  const report = await health(url);
  const stale = !report || report.lastSignalAt === null || now - report.lastSignalAt > staleMs;
  const previous = readState();

  if (!stale) {
    if (previous) {
      try {
        await post("✅ Signal bus đã hoạt động lại.");
        clearState();
      } catch (error) {
        console.error(`[signals] Dead-man không post được tin phục hồi: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    process.exitCode = 0;
    return;
  }

  if (!previous || now - previous.lastAlertAt >= REMINDER_MS) {
    const reason = !report ? "không gọi được /health" : "heartbeat đã quá hạn";
    try {
      await post(`🚨 Signal bus có thể đã chết: ${reason}. Kiểm tra ${url}.`);
    } catch (error) {
      console.error(`[signals] Dead-man không post được cảnh báo: ${error instanceof Error ? error.message : String(error)}`);
    }
    saveState({ staleSince: previous?.staleSince ?? now, lastAlertAt: now });
  }
  process.exitCode = 1;
}

await main();
