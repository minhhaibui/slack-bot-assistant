// Lưu trạng thái watch mention/reply chủ vào data/mentions.json (gitignored).
// Tách riêng khỏi lib/store.ts (tasks FOLLOW_UP/REMIND_ME) — namespace khác, không đụng nhau.
//
// v2 (2026-09-12): gom theo THREAD thay vì list phẳng, vì format dòng chủ rồi
// mới tới người trả lời — tức đơn vị hiển thị là thread, không phải từng message. Thêm `lastDigest`
// (map số thứ tự → thread) để giải lệnh "1. ok" chủ gõ trong digest.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { loadConfig } from "./config.ts";

const DATA_PATH =
  process.env.BOT_MENTIONS_PATH ||
  process.env.ELON_MENTIONS_PATH ||
  `${loadConfig().paths.dataDir}/mentions.json`;

export interface ChannelWideItem {
  channel: string;
  channelName: string;
  ts: string;
  user: string;
  userName: string;
  text: string;
  permalink: string;
  kind: "mention" | "reply";
}

/** Thread đang theo dõi. Root = message chủ viết (kind "reply"), hoặc chính message mention
 *  chủ của người khác (kind "mention" — khi đó rootText là nội dung mention). */
export interface WatchedThread {
  channel: string;
  channelName: string;
  rootTs: string; // ts root (xem caveat conversations.replies trong README)
  rootText: string;
  kind: "reply" | "mention";
  lastCheckedTs: string; // watermark: message tới mốc này đã xét/đã báo
  lastActivityMs: number; // để prune TTL — đếm từ hoạt động CUỐI, thread còn sống thì còn theo dõi
}

/** 1 item trong digest vừa gửi — số `n` là thứ chủ dùng để trả lời ("2. done"). */
export interface DigestItem {
  n: number;
  channel: string;
  threadTs: string; // thread_ts để reply vào
  label: string;
}

export interface MentionsState {
  version: number;
  seeded?: boolean; // first-run guard, giống lib/store.ts — chặn burst lịch sử lúc deploy
  lastMentionTs: string; // ts message-mention-chủ mới nhất đã xử lý
  lastOwnMsgTs: string; // ts message chủ viết mới nhất đã dùng để dò root cần theo dõi
  threads: WatchedThread[];
  channelWideBuffer: ChannelWideItem[]; // gom <!channel> broadcast, flush 1 lần/ngày ở digest 08:45
  lastDigest: { ts: string; items: DigestItem[] } | null; // digest gần nhất — để map lệnh theo số
  lastInboxTs: string; // ts lệnh chủ mới nhất đã xử lý trong digest
}

const EMPTY: MentionsState = {
  version: 2,
  lastMentionTs: "0",
  lastOwnMsgTs: "0",
  threads: [],
  channelWideBuffer: [],
  lastDigest: null,
  lastInboxTs: "0",
};

export function load(): MentionsState {
  if (!existsSync(DATA_PATH)) return { ...EMPTY };
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(DATA_PATH, "utf-8"));
  } catch {
    return { ...EMPTY };
  }
  // Migrate v1 → v2: giữ mốc đã xử lý (không thì deploy xong bot báo lại cả lịch sử),
  // bỏ watchedRoots vì thiếu rootText/kind — 24h sau là tự dựng lại đủ.
  if (raw.version !== 2) {
    return {
      ...EMPTY,
      seeded: raw.seeded,
      lastMentionTs: raw.lastMentionTs ?? "0",
      lastOwnMsgTs: raw.lastOwnMsgTs ?? "0",
      channelWideBuffer: raw.channelWideBuffer ?? [],
    };
  }
  return { ...EMPTY, ...raw };
}

export function save(s: MentionsState): void {
  mkdirSync(dirname(DATA_PATH), { recursive: true });
  writeFileSync(DATA_PATH, JSON.stringify(s, null, 2));
}

/** Thread im 24h → thôi theo dõi (chặn state + số lượt gọi conversations.replies phình vô hạn).
 *  Đếm từ hoạt động cuối chứ không từ ts gốc: chủ reply vào thread = "lặp lại loop", thread đó
 *  còn sống thì phải còn theo dõi. */
export const ROOT_TTL_MS = 24 * 3600_000;
/** Trần cứng: mỗi thread = 1 call conversations.replies mỗi nhịp 30'. Đo thật 2026-09-12: 2 ngày
 *  tin của chủ đẻ ra 80 thread — không chặn thì một tuần bận là chạm rate limit. Giữ thread hoạt
 *  động gần nhất. */
export const MAX_THREADS = 120;
export function pruneThreads(threads: WatchedThread[], nowMs: number): WatchedThread[] {
  return threads
    .filter((t) => nowMs - t.lastActivityMs <= ROOT_TTL_MS)
    .sort((a, b) => b.lastActivityMs - a.lastActivityMs)
    .slice(0, MAX_THREADS);
}

/** true nếu text có broadcast <!channel> — bundle vào digest 1 ngày/lần thay vì báo ngay mỗi 30'. */
export function isChannelWide(text: string): boolean {
  return text.includes("<!channel>");
}
