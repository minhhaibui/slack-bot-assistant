// Ưu tiên secret theo môi trường triển khai, nhưng không bao giờ in token ra log.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";

export interface Secrets {
  SLACK_USER_TOKEN: string;
  SLACK_BOT_TOKEN: string;
  SLACK_APP_TOKEN: string;
  SLACK_CLIENT_ID: string;
  SLACK_CLIENT_SECRET: string;
  SLACK_REFRESH_TOKEN: string;
  SLACK_RELAY_TOKEN: string;
}

type SecretName = keyof Secrets;
type SecretSource = "env" | "dotenv" | "keys" | "missing";

const TOOL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = resolve(TOOL_DIR, ".env");
const KEY_FIELD: Record<SecretName, string> = {
  SLACK_USER_TOKEN: "user_token",
  SLACK_BOT_TOKEN: "bot_token",
  SLACK_APP_TOKEN: "app_token",
  SLACK_CLIENT_ID: "client_id",
  SLACK_CLIENT_SECRET: "client_secret",
  SLACK_REFRESH_TOKEN: "refresh_token",
  SLACK_RELAY_TOKEN: "relay_token",
};

function readDotenv(): Record<string, string> {
  if (!existsSync(ENV_PATH)) return {};
  try {
    const values: Record<string, string> = {};
    for (const line of readFileSync(ENV_PATH, "utf-8").split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!match) continue;
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      values[match[1]] = value;
    }
    return values;
  } catch {
    return {};
  }
}

function readKeys(): Record<string, unknown> {
  const config = loadConfig();
  const { keysFile, keysBlock } = config.paths;
  if (!keysFile) return {};
  try {
    const raw = JSON.parse(readFileSync(keysFile, "utf-8"));
    const block = raw?.[keysBlock];
    return block && typeof block === "object" && !Array.isArray(block) ? block : {};
  } catch {
    return {};
  }
}

function sourceFor(name: SecretName, dotenv = readDotenv(), keys = readKeys()): SecretSource {
  if (process.env[name]) return "env";
  if (dotenv[name]) return "dotenv";
  return typeof keys[KEY_FIELD[name]] === "string" && keys[KEY_FIELD[name]] ? "keys" : "missing";
}

function secretFor(name: SecretName, dotenv: Record<string, string>, keys: Record<string, unknown>): string {
  if (process.env[name]) return process.env[name]!;
  if (dotenv[name]) return dotenv[name];
  const value = keys[KEY_FIELD[name]];
  return typeof value === "string" ? value : "";
}

export function getSecrets(): Secrets {
  const dotenv = readDotenv();
  const keys = readKeys();
  return Object.fromEntries(Object.keys(KEY_FIELD).map((name) => [name, secretFor(name as SecretName, dotenv, keys)])) as Secrets;
}

export function requireSecret(name: SecretName): string {
  const value = getSecrets()[name];
  if (value) return value;
  const config = loadConfig();
  const keysHint = config.paths.keysFile ? `, hoặc ${config.paths.keysFile}.${config.paths.keysBlock}.${KEY_FIELD[name]}` : "";
  throw new Error(`Thiếu ${name} — đặt trong .env hoặc biến môi trường${keysHint}`);
}

function updateDotenv(values: Partial<Record<SecretName, string>>): void {
  const lines = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf-8").split(/\r?\n/) : [];
  const seen = new Set<SecretName>();
  const updated = lines.map((line) => {
    for (const [name, value] of Object.entries(values) as [SecretName, string][]) {
      const match = /^(\s*)((?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=.*$/.exec(line);
      if (match?.[3] !== name) continue;
      seen.add(name);
      return `${match[1]}${match[2]}${name}=${value}`;
    }
    return line;
  });
  for (const [name, value] of Object.entries(values) as [SecretName, string][]) {
    if (!seen.has(name)) updated.push(`${name}=${value}`);
  }
  writeFileSync(ENV_PATH, updated.join("\n"));
}

export function saveUserToken(accessToken: string, refreshToken?: string): void {
  const dotenv = readDotenv();
  const keys = readKeys();
  const source = sourceFor("SLACK_USER_TOKEN", dotenv, keys);
  if (source === "env") {
    console.warn("[token] token vừa refresh nhưng nguồn là biến môi trường — cập nhật thủ công");
    return;
  }
  if (source === "dotenv") {
    const updates: Partial<Record<SecretName, string>> = { SLACK_USER_TOKEN: accessToken };
    if (refreshToken) updates.SLACK_REFRESH_TOKEN = refreshToken;
    updateDotenv(updates);
    return;
  }
  if (source === "keys") {
    const { keysFile: path, keysBlock } = loadConfig().paths;
    try {
      const raw = JSON.parse(readFileSync(path, "utf-8"));
      raw[keysBlock].user_token = accessToken;
      if (refreshToken) raw[keysBlock].refresh_token = refreshToken;
      writeFileSync(path, JSON.stringify(raw, null, 2));
    } catch {
      console.warn("[token] Không thể lưu token vừa refresh vào file keys");
    }
  }
}
