// Cấu hình portable cho bot. Thiếu hoặc hỏng file vẫn chạy bằng giá trị cũ.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "./signals/config.ts";

export interface OwnerConfig {
  slackUserId: string;
  name: string;
  title: string;
  addressAs: string;
  selfAs: string;
  teamAddressAs: string;
}

export interface BotConfigIdentity {
  slackUserId: string;
  name: string;
}

export interface ChannelsConfig {
  digest: string;
  ownerDm: string;
  replyOnly: string; // danh sách channel id cách nhau dấu phẩy; rỗng = không giới hạn
}

export interface WorkspaceConfig {
  domain: string;
}

export interface PathsConfig {
  dataDir: string;
  keysFile: string;
  keysBlock: string;
  workDir: string;
  claudeBin: string;
  logFile: string;
}

export interface ScheduleConfig {
  tz: string;
  businessDays: number[];
  businessStart: string;
  businessEnd: string;
  nudgeAfterHours: number;
}

export interface BotConfig {
  owner: OwnerConfig;
  bot: BotConfigIdentity;
  channels: ChannelsConfig;
  workspace: WorkspaceConfig;
  paths: PathsConfig;
  schedule: ScheduleConfig;
}

const TOOL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CONFIG: BotConfig = {
  owner: {
    slackUserId: "",
    name: "",
    title: "",
    addressAs: "anh",
    selfAs: "em",
    teamAddressAs: "em",
  },
  bot: { slackUserId: "", name: "bot" },
  channels: { digest: "", ownerDm: "", replyOnly: "" },
  workspace: { domain: "" },
  paths: {
    dataDir: resolve(TOOL_DIR, "data"),
    keysFile: "",
    keysBlock: "slack_elon_bot",
    workDir: TOOL_DIR,
    claudeBin: "claude",
    logFile: resolve(TOOL_DIR, "logs", "daemon.log"),
  },
  schedule: {
    tz: "Asia/Ho_Chi_Minh",
    businessDays: [1, 2, 3, 4, 5],
    businessStart: "08:30",
    businessEnd: "17:30",
    nudgeAfterHours: 24,
  },
};

interface CacheEntry {
  mtimeMs: number | null;
  config: BotConfig;
}

const cache = new Map<string, CacheEntry>();

export function defaultConfig(): BotConfig {
  // Bên gọi có thể sửa bản trả về mà không làm thay đổi default dùng chung.
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as BotConfig;
}

export function configPath(): string {
  return process.env.BOT_CONFIG_PATH || resolve(TOOL_DIR, "config", "bot.jsonc");
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function optionalStringValue(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function businessDaysValue(value: unknown, fallback: number[]): number[] {
  if (!Array.isArray(value) || value.some((day) => typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6)) {
    return fallback;
  }
  return value;
}

function timeValue(value: unknown, fallback: string): string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : fallback;
}

function positiveNumberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveConfiguredPath(value: unknown, fallback: string): string {
  const path = stringValue(value, fallback);
  // Cấu hình được copy theo tool nên path tương đối phải bám tool, không bám cwd của pm2/cron.
  return resolve(TOOL_DIR, path);
}

function configuredBinary(value: unknown, fallback: string): string {
  // `claude` là lệnh PATH hợp lệ; chỉ resolve khi người dùng thật sự đưa một path.
  const binary = stringValue(value, fallback);
  return binary.includes("/") ? resolve(TOOL_DIR, binary) : binary;
}

function configuredKeysPath(value: unknown, fallback: string): string {
  // Chuỗi rỗng chủ ý tắt fallback keys JSON.
  if (typeof value !== "string") return fallback;
  if (typeof value === "string" && !value.trim()) return "";
  return resolveConfiguredPath(value, fallback);
}

function normalizeConfig(value: unknown): BotConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("config phải là object");
  const raw = value as Record<string, unknown>;
  const base = defaultConfig();
  const owner = objectValue(raw.owner);
  const bot = objectValue(raw.bot);
  const channels = objectValue(raw.channels);
  const workspace = objectValue(raw.workspace);
  const paths = objectValue(raw.paths);
  const schedule = objectValue(raw.schedule);

  return {
    owner: {
      slackUserId: stringValue(owner.slackUserId, base.owner.slackUserId),
      name: stringValue(owner.name, base.owner.name),
      title: optionalStringValue(owner.title, base.owner.title),
      addressAs: stringValue(owner.addressAs, base.owner.addressAs),
      selfAs: stringValue(owner.selfAs, base.owner.selfAs),
      teamAddressAs: stringValue(owner.teamAddressAs, base.owner.teamAddressAs),
    },
    bot: {
      slackUserId: stringValue(bot.slackUserId, base.bot.slackUserId),
      name: stringValue(bot.name, base.bot.name),
    },
    channels: {
      digest: stringValue(channels.digest, base.channels.digest),
      ownerDm: stringValue(channels.ownerDm, base.channels.ownerDm),
      replyOnly: stringValue(channels.replyOnly, base.channels.replyOnly),
    },
    workspace: { domain: stringValue(workspace.domain, base.workspace.domain) },
    paths: {
      dataDir: resolveConfiguredPath(paths.dataDir, base.paths.dataDir),
      keysFile: configuredKeysPath(paths.keysFile, base.paths.keysFile),
      keysBlock: stringValue(paths.keysBlock, base.paths.keysBlock),
      workDir: resolveConfiguredPath(paths.workDir, base.paths.workDir),
      claudeBin: configuredBinary(paths.claudeBin, base.paths.claudeBin),
      logFile: resolveConfiguredPath(paths.logFile, base.paths.logFile),
    },
    schedule: {
      tz: stringValue(schedule.tz, base.schedule.tz),
      businessDays: businessDaysValue(schedule.businessDays, base.schedule.businessDays),
      businessStart: timeValue(schedule.businessStart, base.schedule.businessStart),
      businessEnd: timeValue(schedule.businessEnd, base.schedule.businessEnd),
      nudgeAfterHours: positiveNumberValue(schedule.nudgeAfterHours, base.schedule.nudgeAfterHours),
    },
  };
}

function withEnvironmentOverrides(config: BotConfig): BotConfig {
  const workDir = process.env.BOT_WORK_DIR || process.env.CEO_BRAIN_DIR;
  return {
    ...config,
    paths: {
      ...config.paths,
      dataDir: process.env.BOT_DATA_DIR || config.paths.dataDir,
      keysFile: process.env.AG_KEYS_PATH || config.paths.keysFile,
      workDir: workDir || config.paths.workDir,
      claudeBin: process.env.CLAUDE_BIN || config.paths.claudeBin,
      logFile: process.env.BOT_LOG_FILE || config.paths.logFile,
    },
  };
}

/** Đọc lại file khi mtime đổi; lỗi cấu hình chỉ quay về default để daemon không dừng. */
export function loadConfig(): BotConfig {
  const fullPath = resolve(configPath());
  const mtimeMs = existsSync(fullPath) ? statSync(fullPath).mtimeMs : null;
  const previous = cache.get(fullPath);
  if (previous && previous.mtimeMs === mtimeMs) return withEnvironmentOverrides(previous.config);

  let config: BotConfig;
  if (mtimeMs === null) {
    // Không báo lỗi khi chưa có file: đây là cách chạy portable mặc định.
    config = defaultConfig();
  } else {
    try {
      config = normalizeConfig(parseJsonc(readFileSync(fullPath, "utf-8")));
    } catch (error) {
      console.warn(`[config] Không đọc được ${fullPath}: ${error instanceof Error ? error.message : String(error)}. Dùng default.`);
      config = defaultConfig();
    }
  }
  cache.set(fullPath, { mtimeMs, config });
  return withEnvironmentOverrides(config);
}

/** Chỉ phục vụ test hoặc tiến trình cần đọc lại sau khi đổi biến môi trường. */
export function clearConfigCache(): void {
  cache.clear();
}

export interface ConfigProblem {
  field: string;
  message: string;
}

/** Field bắt buộc còn trống — dùng để chặn sớm thay vì gọi Slack với ID rỗng. */
export function validateConfig(c: BotConfig = loadConfig()): ConfigProblem[] {
  const required: Array<[string, string]> = [
    ["owner.slackUserId", c.owner.slackUserId],
    ["owner.name", c.owner.name],
    ["bot.slackUserId", c.bot.slackUserId],
    ["channels.digest", c.channels.digest],
  ];
  return required
    .filter(([, value]) => !value.trim())
    .map(([field]) => ({ field, message: `Thiếu cấu hình bắt buộc: ${field}` }));
}

/** Ném lỗi kèm câu chỉ đường chạy `bun run setup` nếu thiếu field bắt buộc. */
export function assertConfigured(c: BotConfig = loadConfig()): void {
  const problems = validateConfig(c);
  if (!problems.length) return;
  throw new Error(`${problems.map((problem) => problem.message).join("; ")}. Chạy \`bun run setup\` để cấu hình bot.`);
}
