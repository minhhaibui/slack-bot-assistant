#!/usr/bin/env bun
// Wizard cấu hình lần đầu. Token chỉ dùng để gọi Slack, tuyệt đối không in ra màn hình.

import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { defaultConfig } from "../lib/config.ts";
import { getSecrets } from "../lib/secrets.ts";

const TOOL_DIR = resolve(import.meta.dir, "..");
const ENV_PATH = resolve(TOOL_DIR, ".env");
const CONFIG_PATH = resolve(TOOL_DIR, "config", "bot.jsonc");
const dryRun = process.argv.includes("--dry-run");

type SlackResponse = Record<string, any>;
type SetupSchedule = {
  tz: string;
  businessDays: number[];
  businessStart: string;
  businessEnd: string;
  nudgeAfterHours: number;
};

async function slack(token: string, method: string, params: Record<string, string> = {}): Promise<SlackResponse> {
  const response = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const json = (await response.json()) as SlackResponse;
  if (!json.ok) throw new Error(`Slack ${method}: ${json.error || "lỗi không rõ"}`);
  return json;
}

function value(value: string): string {
  return JSON.stringify(value);
}

function renderConfig(input: {
  ownerId: string; ownerName: string; ownerTitle: string; addressAs: string; selfAs: string; teamAddressAs: string;
  botId: string; botName: string; digest: string; ownerDm: string; domain: string; workDir: string; claudeBin: string;
  keysBlock: string; schedule: SetupSchedule;
}): string {
  return `{
  "owner": {
    // Slack member ID của chủ workspace, lấy bằng auth.test với user token.
    "slackUserId": ${value(input.ownerId)},
    // Tên và chức danh xuất hiện trong prompt/báo cáo của bot.
    "name": ${value(input.ownerName)},
    "title": ${value(input.ownerTitle)},
    // Cách xưng hô tiếng Việt của bot với chủ và với team.
    "addressAs": ${value(input.addressAs)},
    "selfAs": ${value(input.selfAs)},
    "teamAddressAs": ${value(input.teamAddressAs)},
  },
  "bot": {
    // Slack member ID và tên hiển thị của bot, lấy bằng auth.test/users.info.
    "slackUserId": ${value(input.botId)},
    "name": ${value(input.botName)},
  },
  "channels": {
    // Kênh nhận digest; bot phải được mời vào kênh này.
    "digest": ${value(input.digest)},
    // DM chủ ↔ bot, chỉ dùng để nhận tin; để rỗng nếu Slack không mở được.
    "ownerDm": ${value(input.ownerDm)},
  },
  "workspace": {
    // Domain trong URL Slack, lấy từ auth.test.
    "domain": ${value(input.domain)},
  },
  "paths": {
    // Các path relative bám theo thư mục tool.
    "dataDir": "data",
    "keysFile": "",
    // Tên key/block trong keysFile chứa token Slack; đây không phải đường dẫn.
    "keysBlock": ${value(input.keysBlock)},
    "workDir": ${value(input.workDir)},
    "claudeBin": ${value(input.claudeBin)},
    "logFile": "logs/daemon.log",
  },
  "schedule": {
    // Múi giờ dùng để tính giờ hành chính và lịch nhắc.
    "tz": ${value(input.schedule.tz)},
    // Các ngày làm việc, theo Date.getDay(): Chủ nhật=0, Thứ hai=1 ... Thứ bảy=6.
    "businessDays": ${JSON.stringify(input.schedule.businessDays)},
    // Giờ bắt đầu và kết thúc giờ hành chính (HH:MM, 24 giờ).
    "businessStart": ${value(input.schedule.businessStart)},
    "businessEnd": ${value(input.schedule.businessEnd)},
    // Số giờ sau khi giao việc thì bot bắt đầu nhắc.
    "nudgeAfterHours": ${input.schedule.nudgeAfterHours},
  },
}\n`;
}

function preferredName(user: SlackResponse): string {
  return user.user?.profile?.real_name || user.user?.real_name || user.user?.name || "";
}

function findClaude(): string {
  const found = Bun.spawnSync(["which", "claude"]);
  return found.exitCode === 0 ? found.stdout.toString().trim() : "claude";
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (label: string, fallback = ""): Promise<string> => {
    const answer = (await rl.question(fallback ? `${label} [${fallback}]: ` : `${label}: `)).trim();
    return answer || fallback;
  };

  try {
    const enteredSecrets: Partial<Record<"SLACK_BOT_TOKEN" | "SLACK_USER_TOKEN" | "SLACK_APP_TOKEN" | "SLACK_CLIENT_ID" | "SLACK_CLIENT_SECRET", string>> = {};
    if (!process.stdin.isTTY && !existsSync(ENV_PATH)) {
      throw new Error("Không có .env và không có terminal để hỏi token. Tạo .env hoặc chạy bun run setup trong terminal.");
    }
    if (!existsSync(ENV_PATH)) {
      console.log("Chưa có .env; nhập token Slack (không lưu vào log).\n");
      const entries = [
        ["SLACK_BOT_TOKEN", "SLACK_BOT_TOKEN (xoxb)", true],
        ["SLACK_USER_TOKEN", "SLACK_USER_TOKEN (xoxp)", true],
        ["SLACK_APP_TOKEN", "SLACK_APP_TOKEN (xapp, Socket Mode; có thể bỏ trống)", false],
        ["SLACK_CLIENT_ID", "SLACK_CLIENT_ID (token rotation; có thể bỏ trống)", false],
        ["SLACK_CLIENT_SECRET", "SLACK_CLIENT_SECRET (token rotation; có thể bỏ trống)", false],
      ] as const;
      const lines: string[] = [];
      for (const [key, label, required] of entries) {
        const token = await ask(label);
        if (required && !token) throw new Error(`Thiếu ${key}. Cần token có scope Slack phù hợp, rồi chạy lại bun run setup.`);
        lines.push(`${key}=${token}`);
        enteredSecrets[key] = token;
      }
      if (!dryRun) {
        writeFileSync(ENV_PATH, `${lines.join("\n")}\n`, { mode: 0o600 });
        chmodSync(ENV_PATH, 0o600);
      }
    }

    const secrets = { ...getSecrets(), ...enteredSecrets };
    if (!secrets.SLACK_USER_TOKEN || !secrets.SLACK_BOT_TOKEN) {
      throw new Error("Thiếu SLACK_USER_TOKEN hoặc SLACK_BOT_TOKEN trong .env. User token cần scope đọc, bot token cần scope ghi.");
    }
    const ownerAuth = await slack(secrets.SLACK_USER_TOKEN, "auth.test");
    const botAuth = await slack(secrets.SLACK_BOT_TOKEN, "auth.test");
    const ownerInfo = await slack(secrets.SLACK_USER_TOKEN, "users.info", { user: ownerAuth.user_id });
    const botInfo = await slack(secrets.SLACK_USER_TOKEN, "users.info", { user: botAuth.user_id });

    const ownerName = await ask("Tên chủ workspace", preferredName(ownerInfo));
    if (!ownerName) throw new Error("Tên chủ không được để trống.");
    const ownerTitle = await ask("Chức danh");
    const addressAs = await ask("Bot gọi chủ là", "anh");
    const selfAs = await ask("Bot tự xưng là", "em");
    const teamAddressAs = await ask("Bot gọi team là", "em");
    const botName = await ask("Tên bot", preferredName(botInfo) || "bot");

    const channelName = await ask("Tên kênh digest (ví dụ sam-daily-digest)");
    let cursor = "";
    let channel: SlackResponse | undefined;
    do {
      const page = await slack(secrets.SLACK_USER_TOKEN, "conversations.list", {
        types: "public_channel,private_channel", exclude_archived: "true", limit: "200", ...(cursor ? { cursor } : {}),
      });
      channel = page.channels?.find((item: SlackResponse) => item.name === channelName);
      cursor = page.response_metadata?.next_cursor || "";
    } while (!channel && cursor);
    const digest = channel?.id || await ask("Không thấy kênh; nhập trực tiếp Channel ID (C...)");
    if (!digest) throw new Error("Cần channel ID digest. Kiểm tra user token có channels:read/groups:read.");
    const digestLabel = channel ? `#${channel.name}` : "ID đã nhập";
    const confirmed = (await ask(`Dùng ${digestLabel} (${digest})? y/N`, "N")).toLowerCase();
    if (!["y", "yes", "có", "co"].includes(confirmed)) throw new Error("Đã huỷ trước khi ghi cấu hình.");

    let ownerDm = "";
    try {
      ownerDm = (await slack(secrets.SLACK_USER_TOKEN, "conversations.open", { users: botAuth.user_id })).channel?.id || "";
    } catch (error) {
      console.warn(`Không mở được DM chủ ↔ bot, bỏ qua: ${error instanceof Error ? error.message : String(error)}`);
    }
    const workDir = await ask("paths.workDir (CWD khi chạy claude)", TOOL_DIR);
    const claudeBin = await ask("paths.claudeBin", findClaude());
    const defaults = defaultConfig();
    let schedule: SetupSchedule = { ...defaults.schedule };
    const useDefaultSchedule = (await rl.question("Dùng giờ hành chính mặc định T2–T6 08:30–17:30 (Asia/Ho_Chi_Minh)? [Y/n] ")).trim().toLowerCase();
    if (useDefaultSchedule && !["y", "yes", "có", "co"].includes(useDefaultSchedule)) {
      const businessDays = (await ask("schedule.businessDays (0=CN, 1=T2 ... 6=T7)", defaults.schedule.businessDays.join(",")))
        .split(",")
        .map((day) => Number(day.trim()));
      const businessStart = await ask("schedule.businessStart (HH:MM)", defaults.schedule.businessStart);
      const businessEnd = await ask("schedule.businessEnd (HH:MM)", defaults.schedule.businessEnd);
      const nudgeAfterHours = Number(await ask("schedule.nudgeAfterHours", String(defaults.schedule.nudgeAfterHours)));
      if (businessDays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) throw new Error("schedule.businessDays phải gồm các số nguyên từ 0 đến 6.");
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(businessStart) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(businessEnd)) {
        throw new Error("schedule.businessStart và schedule.businessEnd phải theo dạng HH:MM.");
      }
      if (!Number.isFinite(nudgeAfterHours) || nudgeAfterHours <= 0) throw new Error("schedule.nudgeAfterHours phải lớn hơn 0.");
      schedule = { tz: await ask("schedule.tz", defaults.schedule.tz), businessDays, businessStart, businessEnd, nudgeAfterHours };
    }
    const content = renderConfig({
      ownerId: ownerAuth.user_id, ownerName, ownerTitle, addressAs, selfAs, teamAddressAs,
      botId: botAuth.user_id, botName, digest, ownerDm,
      domain: new URL(ownerAuth.url).host, workDir, claudeBin, keysBlock: defaults.paths.keysBlock, schedule,
    });

    if (existsSync(CONFIG_PATH) && !dryRun) {
      const overwrite = (await ask("config/bot.jsonc đã có; ghi đè? y/N", "N")).toLowerCase();
      if (!["y", "yes", "có", "co"].includes(overwrite)) throw new Error("Không ghi đè config hiện có.");
      copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak`);
    }
    if (dryRun) console.log(`\n--- config/bot.jsonc (dry-run) ---\n${content}--- hết config ---`);
    else {
      mkdirSync(resolve(TOOL_DIR, "config"), { recursive: true });
      writeFileSync(CONFIG_PATH, content, { mode: 0o600 });
    }
    console.log(`\nĐã cấu hình: chủ ${ownerName} (${ownerAuth.user_id}), bot ${botName} (${botAuth.user_id}), ${digestLabel} (${digest}), DM ${ownerDm || "(trống)"}.`);
    console.log("Tiếp theo: mời bot vào kênh digest; bật Socket Mode nếu dùng daemon; rồi chạy pm2 start ecosystem.config.cjs.");
  } finally {
    rl.close();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Setup chưa hoàn tất: ${message}`);
  if (message.startsWith("Slack ")) {
    console.error("Gợi ý: kiểm tra đúng loại token và các scope cần thiết trong README, rồi cài lại app nếu vừa đổi scope.");
  }
  process.exitCode = 1;
});
