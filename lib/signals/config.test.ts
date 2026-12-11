import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearConfigCache, defaultConfig, getConfig, parseJsonc } from "./config.ts";

function tempDir(): string {
  return mkdtempSync("/tmp/signals-config-");
}

test("strip comment không phá URL https:// nằm trong string", () => {
  const value = parseJsonc('{ // comment\n "url": "https://x.com/a//b", /* block */ "x": 1, }') as any;
  expect(value).toEqual({ url: "https://x.com/a//b", x: 1 });
});

test("file config thiếu dùng default", () => {
  const dir = tempDir();
  try {
    const config = getConfig(join(dir, "missing.jsonc"));
    expect(config).toEqual(defaultConfig());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JSON hỏng dùng default và không throw", () => {
  const dir = tempDir();
  const path = join(dir, "signals.jsonc");
  try {
    writeFileSync(path, "{ hỏng json");
    expect(() => getConfig(path)).not.toThrow();
    expect(getConfig(path)).toEqual(defaultConfig());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hot reload khi mtime thay đổi", () => {
  const dir = tempDir();
  const path = join(dir, "signals.jsonc");
  try {
    writeFileSync(path, '{ "channel": "C_ONE" }');
    expect(getConfig(path).channel).toBe("C_ONE");
    writeFileSync(path, '{ "channel": "C_TWO" }');
    utimesSync(path, new Date("2026-01-01T00:00:00.000Z"), new Date("2026-01-01T00:00:02.000Z"));
    expect(getConfig(path).channel).toBe("C_TWO");
  } finally {
    clearConfigCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
