import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearConfigCache } from "./config.ts";
import { getSecrets, saveUserToken } from "./secrets.ts";

const SECRET_ENV_NAMES = [
  "SLACK_USER_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_CLIENT_ID",
  "SLACK_CLIENT_SECRET",
  "SLACK_REFRESH_TOKEN",
] as const;

test("đọc và ghi token bằng paths.keysBlock tùy biến", () => {
  const dir = mkdtempSync("/tmp/elon-secrets-");
  const configPath = join(dir, "bot.jsonc");
  const keysPath = join(dir, "keys.json");
  const previousConfigPath = process.env.BOT_CONFIG_PATH;
  const previousSecrets = new Map(SECRET_ENV_NAMES.map((name) => [name, process.env[name]]));
  try {
    for (const name of SECRET_ENV_NAMES) delete process.env[name];
    writeFileSync(configPath, JSON.stringify({ paths: { keysFile: keysPath, keysBlock: "another_slack_block" } }));
    writeFileSync(keysPath, JSON.stringify({ another_slack_block: { user_token: "old-user", refresh_token: "old-refresh" } }));
    process.env.BOT_CONFIG_PATH = configPath;
    clearConfigCache();

    expect(getSecrets().SLACK_USER_TOKEN).toBe("old-user");
    saveUserToken("new-user", "new-refresh");
    expect(JSON.parse(readFileSync(keysPath, "utf-8"))).toEqual({
      another_slack_block: { user_token: "new-user", refresh_token: "new-refresh" },
    });
  } finally {
    if (previousConfigPath === undefined) delete process.env.BOT_CONFIG_PATH;
    else process.env.BOT_CONFIG_PATH = previousConfigPath;
    for (const name of SECRET_ENV_NAMES) {
      const previous = previousSecrets.get(name);
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
    clearConfigCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
