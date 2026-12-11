// pm2 config portable cho bot. Reboot: pm2 resurrect sẽ dựng lại các app đã `pm2 save`.
// daemon chạy bằng NODE (không bun): bun shim `ws` làm ping vỡ → socket rớt mỗi ~7s.
// 3 job định kỳ chạy bằng bun, autorestart:false + cron_restart → chạy xong là exit (status stopped là ĐÚNG).

const { execFileSync } = require("child_process");
const { existsSync, readFileSync } = require("fs");
const { dirname, resolve } = require("path");
const DIR = __dirname;

function which(command) {
  try { return execFileSync("which", [command], { encoding: "utf8" }).trim(); } catch { return ""; }
}
function binary(envName, command, common) {
  return process.env[envName] || which(command) || common.find(existsSync) || command;
}
function configValue(name, fallback = "") {
  try { return new RegExp(`"${name}"\\s*:\\s*"([^"]*)"`).exec(readFileSync(resolve(DIR, "config/bot.jsonc"), "utf8"))?.[1] || fallback; } catch { return fallback; }
}
function botConfigName() {
  try { return /"bot"\s*:\s*\{[\s\S]*?"name"\s*:\s*"([^"]*)"/.exec(readFileSync(resolve(DIR, "config/bot.jsonc"), "utf8"))?.[1] || "elon"; } catch { return "elon"; }
}
const HOME = process.env.HOME || "";
const BUN = binary("BUN_BIN", "bun", [resolve(HOME, ".bun/bin/bun")]);
const NODE = binary("NODE_BIN", "node", ["/opt/homebrew/bin/node", "/usr/local/bin/node"]);
const botName = botConfigName().replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "") || "elon";

// Ưu tiên env → .env → keys JSON, giống lib/secrets.ts. Hàm ngắn vì CJS không import được TypeScript.
let dotenvCache;
function dotenv() {
  if (dotenvCache) return dotenvCache;
  const env = {};
  try {
    for (const line of readFileSync(resolve(DIR, ".env"), "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
      if (match) env[match[1]] = match[2].replace(/^['"]|['"]$/g, "");
    }
  } catch {}
  return dotenvCache = env;
}
function envValue(name, fallback) {
  return process.env[name] || dotenv()[name] || fallback;
}
function signalsToken() {
  const token = envValue("SIGNALS_WEBHOOK_TOKEN", "");
  if (token) return token;
  try {
    const path = process.env.AG_KEYS_PATH || configValue("keysFile");
    if (!path) return "";
    return JSON.parse(readFileSync(resolve(DIR, path), "utf8")).signals_webhook?.token || "";
  } catch { return ""; }
}

const pathDirs = [BUN, NODE].filter((path) => path.includes("/")).map(dirname);
const env = {
  HOME,
  TZ: configValue("tz", process.env.TZ || ""),
  PATH: [...pathDirs, process.env.PATH || ""].filter(Boolean).join(":"),
  BUN_NO_AUTO_INSTALL: "1",
  DO_NOT_TRACK: "1",
  SIGNALS_WEBHOOK_TOKEN: signalsToken(),
  SIGNALS_PORT: envValue("SIGNALS_PORT", "8788"), // 8787 đã bị `bun run src/cli.ts bot:serve` chiếm trên Mac Mini
  // Mặc định chỉ local. Ví dụ bind `100.105.144.109` qua SIGNALS_HOST nếu Grafana/deadman ở máy khác cần gọi Tailscale.
  SIGNALS_HOST: envValue("SIGNALS_HOST", "127.0.0.1"),
};

const job = (name, arg, cron) => ({
  name: `${botName}-${name}`,
  cwd: DIR,
  // Gọi THẲNG binary bun (interpreter "none"). Đặt `interpreter: BUN` thì pm2 chạy qua
  // ProcessContainerForkBun.js → `require()` runner.ts và chết ngay vì file có top-level await
  // ("require() async module ... is unsupported").
  script: BUN,
  args: `run runner.ts ${arg}`,
  interpreter: "none",
  autorestart: false,
  cron_restart: cron,
  env,
});

module.exports = {
  apps: [
    {
      name: `${botName}-daemon`,
      cwd: DIR,
      script: "daemon.ts",
      interpreter: NODE,
      autorestart: true,
      restart_delay: 15000,
      max_restarts: 50,
      env,
    },
    job("heartbeat", "heartbeat", "* 8-17 * * 1-5"),
    job("mentions", "mentions", "*/30 8-17 * * 1-5"),
    // inbox: bắt lệnh chủ trả lời dưới digest ("ok all" / "1. ok") → nhắn vào thread AS chủ.
    job("inbox", "inbox", "* 8-17 * * 1-5"),
    // nudge: chỉ chạy giờ hành chính T2-T6 — code còn gác inBusinessHours() lần nữa.
    job("nudge", "nudge", "*/30 8-17 * * 1-5"),
    job("digest", "digest", "45 8 * * 1-5"),
    job("checklist", "checklist", "30 17 * * 1-5"),
  ],
};
