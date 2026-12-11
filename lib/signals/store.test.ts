import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendEmitted, emittedPath, emptyState, loadState, saveState, statePath } from "./store.ts";

function withTempState(run: (path: string) => void): void {
  const dir = mkdtempSync("/tmp/signals-store-");
  const path = join(dir, "signals-state.json");
  process.env.SIGNALS_STATE_PATH = path;
  try {
    run(statePath());
  } finally {
    delete process.env.SIGNALS_STATE_PATH;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("saveState ghi JSON nguyên tử", () => {
  withTempState((path) => {
    const state = emptyState();
    state.seen.one = 123;
    saveState(state, 1_000, path);
    expect(existsSync(path)).toBe(true);
    expect(loadState(path).seen.one).toBe(123);
    expect(readdirSync(dirname(path)).some((name) => name.endsWith(".signals.tmp"))).toBe(false);
  });
});

test("saveState prune seen 48h và lastFired 30 ngày", () => {
  withTempState((path) => {
    const now = 40 * 24 * 60 * 60 * 1000;
    const state = emptyState();
    state.seen.old = now - 48 * 60 * 60 * 1000 - 1;
    state.seen.fresh = now - 48 * 60 * 60 * 1000 + 1;
    state.lastFired.old = now - 30 * 24 * 60 * 60 * 1000 - 1;
    state.lastFired.fresh = now - 30 * 24 * 60 * 60 * 1000 + 1;
    state.streak.old = 3;
    state.streak.fresh = 2;
    saveState(state, now, path);
    const saved = loadState(path);
    expect(saved.seen).toEqual({ fresh: state.seen.fresh });
    expect(saved.lastFired).toEqual({ fresh: state.lastFired.fresh });
    expect(saved.streak).toEqual({ fresh: 2 });
  });
});

test("appendEmitted ghi đúng số dòng JSONL", () => {
  withTempState((path) => {
    const log = emittedPath(path);
    appendEmitted({ id: 1 }, log);
    appendEmitted({ id: 2 }, log);
    expect(readFileSync(log, "utf-8").trim().split("\n").map(JSON.parse)).toEqual([{ id: 1 }, { id: 2 }]);
  });
});
