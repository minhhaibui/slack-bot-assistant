// Spawn `claude` CLI (dùng OAuth token có sẵn trên máy — như slack-digest/elon-bot).
// Dùng alias model (haiku|sonnet|opus) => TỰ động lấy bản mới nhất của mỗi tier.

import { spawn } from "child_process";
import { resolve } from "path";
import { loadConfig } from "./config.ts";

const config = loadConfig();
const CLAUDE_BIN = config.paths.claudeBin;
const CEO_BRAIN_DIR = config.paths.workDir;
export const SECOND_BRAIN_DIR = process.env.SECOND_BRAIN_DIR || resolve(import.meta.dirname, "../../second-brain");

export type Tier = "haiku" | "sonnet" | "opus";

export interface ClaudeResult {
  stdout: string;
  exitCode: number;
  timedOut: boolean; // bị giết vì quá timeoutMs (khác hẳn lỗi thường — caller cần báo Sam)
}

// Chặn tool cho mọi lượt chạy không cần tool (router, parse deadline) và BẮT BUỘC cho
// input đến từ NGƯỜI KHÁC với chủ. Phải có cả Grep/Glob — hai tool đó đọc được nội dung file,
// tức đọc được `private/` (lương, API key). Task cũng chặn: subagent mang tool riêng của nó.
// (Không có "SlashCommand" — CLI báo "matches no known tool", chỉ tổ gây warning mỗi lượt chạy.)
const NO_TOOLS = "Bash,BashOutput,KillShell,Edit,Write,NotebookEdit,Read,Glob,Grep,WebFetch,WebSearch,Task";
// brainOnly: người khác hỏi → chỉ được ĐỌC second brain. Không bypassPermissions + cwd = brain nên
// Read/Grep/Glob ngoài thư mục này cần xin quyền, mà -p không ai duyệt → bị từ chối.
const WRITE_AND_EXEC_TOOLS = "Bash,BashOutput,KillShell,Edit,Write,NotebookEdit,WebFetch,WebSearch,Task";

/**
 * Chạy claude headless. `tier` là alias → luôn map tới model mới nhất của tier đó.
 * router (phân luồng) nên KHÔNG cần tool → dùng --disallowedTools để nhanh & rẻ.
 */
export function runClaude(
  prompt: string,
  tier: Tier,
  opts: { timeoutMs?: number; noTools?: boolean; brainOnly?: boolean } = {}
): Promise<ClaudeResult> {
  const timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000;
  const args = opts.brainOnly
    ? ["-p", prompt, "--model", tier, "--disallowedTools", WRITE_AND_EXEC_TOOLS]
    : ["-p", prompt, "--model", tier, "--permission-mode", "bypassPermissions"];
  if (opts.noTools) args.push("--disallowedTools", NO_TOOLS);

  return new Promise((resolve) => {
    const child = spawn(CLAUDE_BIN, args, {
      cwd: opts.brainOnly ? SECOND_BRAIN_DIR : CEO_BRAIN_DIR,
      env: { ...process.env, HOME: process.env.HOME },
    });
    child.stdin?.end(); // không có input → đóng ngay, khỏi chờ 3s
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (stderr) console.error(`[claude ${tier}] stderr: ${stderr.slice(0, 300)}`);
      if (timedOut)
        console.error(
          `[claude ${tier}] TIMEOUT sau ${timeoutMs >= 60000 ? `${Math.round(timeoutMs / 60000)} phút` : `${timeoutMs / 1000}s`}`
        );
      resolve({ stdout: stdout.trim(), exitCode: code ?? 1, timedOut });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      console.error(`[claude ${tier}] spawn error: ${err.message}`);
      resolve({ stdout: "", exitCode: 1, timedOut });
    });
  });
}
