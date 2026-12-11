// Lưu trạng thái task vào data/tasks.json (gitignored).

import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, renameSync, rmSync } from "fs";
import { dirname } from "path";
import { loadConfig } from "./config.ts";

const DATA_PATH =
  process.env.BOT_TASKS_PATH ||
  process.env.ELON_TASKS_PATH ||
  `${loadConfig().paths.dataDir}/tasks.json`;
const INBOX_PATH = DATA_PATH.replace(/tasks\.json$/, "inbox.jsonl");

export type Lane = "FOLLOW_UP" | "REMIND_ME" | "RECURRING" | "ACTION_NOW" | "QUESTION" | "IGNORE";

export interface Task {
  id: string; // `${channel}:${ts}`
  channel: string;
  ts: string;
  threadTs?: string; // thread gốc nếu mention là REPLY (≠ ts). Chủ react/đóng thường nhắm message GỐC.
  permalink: string;
  lane: Lane;
  content: string;
  assignees: { id: string; name: string }[];
  createdMs: number;
  deadlineMs: number;
  deadlineLabel: string;
  deadlineConfidence: "explicit" | "inferred" | "none";
  needsDeadline: boolean; // chờ chủ trả lời hạn (tạm chưa nhắc mốc)
  deadlineAskedAt?: number; // epoch ms lúc bot hỏi hạn (đếm 6h → default +2 ngày)
  deadlineReplyChecked?: string; // ts reply cuối đã thử parse hạn (tránh parse lại)
  modelOverride?: "opus";
  notifyAll?: boolean;
  remindersSent: string[]; // "80" | "100" | "120"
  status: "open" | "done" | "ignored";
  doneReason?: string; // reaction | thread-comment | executed | ignored | route-error | default-deadline
  doneAt?: string;
  addedAt: string;
}

export interface Store {
  version: number;
  seeded?: boolean; // đã backfill mention lịch sử chưa (chống burst lúc deploy)
  tasks: Record<string, Task>;
}

export function load(): Store {
  if (!existsSync(DATA_PATH)) return { version: 1, tasks: {} };
  try {
    return JSON.parse(readFileSync(DATA_PATH, "utf-8"));
  } catch {
    return { version: 1, tasks: {} };
  }
}

export function save(s: Store): void {
  mkdirSync(dirname(DATA_PATH), { recursive: true });
  writeFileSync(DATA_PATH, JSON.stringify(s, null, 2));
}

export function openTasks(s: Store): Task[] {
  return Object.values(s.tasks).filter((t) => t.status === "open");
}

// ---- Inbox: daemon (real-time) APPEND, heartbeat (poll) DRAIN ----
// Chỉ heartbeat ghi tasks.json → không cần lock. Daemon chỉ append 1 dòng JSON/lần.

/** Daemon gọi: ghi 1 task record đã xử lý vào inbox để heartbeat nạp vào tasks.json. */
export function appendInbox(t: Task): void {
  mkdirSync(dirname(INBOX_PATH), { recursive: true });
  appendFileSync(INBOX_PATH, JSON.stringify(t) + "\n");
}

/** Heartbeat gọi: lấy hết record trong inbox (rename atomic để daemon append tiếp không mất). */
export function drainInbox(): Task[] {
  if (!existsSync(INBOX_PATH)) return [];
  const tmp = INBOX_PATH + "." + Date.now() + ".draining";
  try {
    renameSync(INBOX_PATH, tmp);
  } catch {
    return [];
  }
  const out: Task[] = [];
  for (const line of readFileSync(tmp, "utf-8").split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try {
      out.push(JSON.parse(s));
    } catch {
      /* bỏ dòng hỏng */
    }
  }
  rmSync(tmp, { force: true });
  return out;
}

/** Daemon gọi khi khởi động: các id đã biết (để bỏ qua event replay). */
export function knownIds(): Set<string> {
  return new Set(Object.keys(load().tasks));
}

/** doneReason đánh dấu 1 dòng inbox là LỆNH ĐÓNG task, không phải task mới. */
export const CLOSE_MARKER = "thread-done-realtime";

/** MỌI task đang mở thuộc cùng 1 thread — kể cả task sinh ra từ chính REPLY trong thread đó.
 *  Có hàm này vì `findOpenTask(channel:threadTs)` chỉ khớp task tạo từ message GỐC: chủ mention
 *  bot giữa thread thì task mang ts của reply, nên "done" sau đó không tìm thấy task nào
 *  → task treo mãi và digest nhắc hoài (case #sam-daily-digest 2026-08-12). */
export function findOpenTasksInThread(channel: string, threadTs: string): Task[] {
  const inThread = (t: Task) => t.channel === channel && (t.threadTs === threadTs || t.ts === threadTs);
  const byId = new Map<string, Task>();
  for (const t of Object.values(load().tasks)) if (t.status === "open" && inThread(t)) byId.set(t.id, t);
  if (existsSync(INBOX_PATH)) {
    for (const line of readFileSync(INBOX_PATH, "utf-8").split("\n")) {
      const s = line.trim();
      if (!s) continue;
      try {
        const r: Task = JSON.parse(s);
        if (!inThread(r)) continue;
        if (r.doneReason === CLOSE_MARKER || r.status !== "open") byId.delete(r.id);
        else byId.set(r.id, r);
      } catch {
        /* bỏ dòng hỏng */
      }
    }
  }
  return [...byId.values()];
}

/** Daemon gọi: task đang mở với id này? Xem cả tasks.json lẫn inbox chưa drain
 *  (task vừa tạo giữa 2 nhịp heartbeat còn nằm trong inbox). */
export function findOpenTask(id: string): Task | null {
  const t = load().tasks[id];
  if (t) return t.status === "open" ? t : null;
  if (!existsSync(INBOX_PATH)) return null;
  let found: Task | null = null;
  for (const line of readFileSync(INBOX_PATH, "utf-8").split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try {
      const r: Task = JSON.parse(s);
      if (r.id !== id) continue;
      if (r.doneReason === CLOSE_MARKER) found = null; // đã có lệnh đóng trước đó
      else found = r.status === "open" ? r : null;
    } catch {
      /* bỏ dòng hỏng */
    }
  }
  return found;
}
