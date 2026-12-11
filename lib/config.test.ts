import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clearConfigCache, defaultConfig, loadConfig, validateConfig } from "./config.ts";

function withConfig(path: string, run: () => void): void {
  const previous = process.env.BOT_CONFIG_PATH;
  process.env.BOT_CONFIG_PATH = path;
  clearConfigCache();
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.BOT_CONFIG_PATH;
    else process.env.BOT_CONFIG_PATH = previous;
    clearConfigCache();
  }
}

test("bot config thiếu dùng default mà không throw", () => {
  const dir = mkdtempSync("/tmp/elon-config-");
  try {
    withConfig(join(dir, "missing.jsonc"), () => expect(loadConfig()).toEqual(defaultConfig()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bot config JSONC normalize field và resolve path relative theo tool", () => {
  const dir = mkdtempSync("/tmp/elon-config-");
  const path = join(dir, "bot.jsonc");
  try {
    writeFileSync(path, '{ // comment\n "owner": { "name": "Linh" }, "paths": { "dataDir": "tmp/data", }, }');
    withConfig(path, () => {
      const config = loadConfig();
      expect(config.owner.name).toBe("Linh");
      expect(config.owner.selfAs).toBe(defaultConfig().owner.selfAs);
      // Không so với tên thư mục tool (repo này được copy đi nơi khác thì tên đổi) —
      // chỉ cần: path tương đối đã thành tuyệt đối và bám đúng thư mục chứa lib/.
      expect(isAbsolute(config.paths.dataDir)).toBe(true);
      expect(config.paths.dataDir).toBe(resolve(dirname(fileURLToPath(import.meta.url)), "..", "tmp/data"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bot config đọc lại khi mtime thay đổi", () => {
  const dir = mkdtempSync("/tmp/elon-config-");
  const path = join(dir, "bot.jsonc");
  try {
    writeFileSync(path, '{ "workspace": { "domain": "one.slack.com" } }');
    withConfig(path, () => {
      expect(loadConfig().workspace.domain).toBe("one.slack.com");
      writeFileSync(path, '{ "workspace": { "domain": "two.slack.com" } }');
      utimesSync(path, new Date("2026-01-01T00:00:00.000Z"), new Date("2026-01-01T00:00:02.000Z"));
      expect(loadConfig().workspace.domain).toBe("two.slack.com");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bot config normalize schedule và bỏ giá trị sai", () => {
  const dir = mkdtempSync("/tmp/elon-config-");
  const path = join(dir, "bot.jsonc");
  try {
    writeFileSync(path, '{ "schedule": { "tz": "Europe/Paris", "businessDays": [1, 7], "businessStart": "8:30", "businessEnd": "18:00", "nudgeAfterHours": 0 } }');
    withConfig(path, () => {
      const schedule = loadConfig().schedule;
      expect(schedule.tz).toBe("Europe/Paris");
      expect(schedule.businessDays).toEqual(defaultConfig().schedule.businessDays);
      expect(schedule.businessStart).toBe(defaultConfig().schedule.businessStart);
      expect(schedule.businessEnd).toBe("18:00");
      expect(schedule.nudgeAfterHours).toBe(defaultConfig().schedule.nudgeAfterHours);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateConfig báo đúng các field bắt buộc còn thiếu", () => {
  const config = defaultConfig();
  expect(validateConfig(config).map((problem) => problem.field)).toEqual([
    "owner.slackUserId",
    "owner.name",
    "bot.slackUserId",
    "channels.digest",
  ]);
  config.owner.name = "Linh";
  expect(validateConfig(config).map((problem) => problem.field)).not.toContain("owner.name");
});
