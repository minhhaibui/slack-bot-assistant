// Helper THUẦN cho luồng mention/reply chủ (không I/O, không LLM → test bằng `bun test`):
//   - render digest gom theo thread + ĐÁNH SỐ (số là thứ chủ dùng để trả lời "1. ok")
//   - đọc lệnh chủ trả lời trong digest (ok all / bullet theo số / đã đọc hết)
//   - chọn câu ack khi "ok all" (deterministic theo seed → test được, vẫn đa dạng giữa các thread)

import { persona } from "./persona.ts";

export interface RenderReply {
  who: string;
  text: string;
}

export interface RenderGroup {
  n: number;
  ownerLine: string | null; // tóm tắt câu chủ đã viết; null = mention lẻ (không nằm trong thread của chủ)
  channelName: string;
  replies: RenderReply[];
  permalink: string;
}

/** 1 dòng, cắt bớt cho gọn — giữ nguyên cú pháp <@U..>/<!channel> để Slack tự render. */
export function shortText(text: string, max = 200): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? oneLine.slice(0, max) + "…" : oneLine;
}

export const DIGEST_FOOTER =
  '_Trả lời: `ok all` · theo số `1. ok` / `2. done` / `3. <nội dung>` · hoặc `đọc hết rồi` để chốt sổ._';

/** Format Sam chốt 2026-09-12: mỗi item = 1 số; 1 người trả lời → 1 dòng, nhiều người → gạch đầu dòng. */
export function renderDigest(groups: RenderGroup[]): string {
  const { ownerName, addressOwner } = persona();
  const blocks = groups.map((g) => {
    const head = g.ownerLine
      ? `*${g.n}.* ${ownerName}: ${g.ownerLine}`
      : `*${g.n}.* _#${g.channelName}_ — mention ${addressOwner}`;
    const body =
      g.replies.length === 1
        ? [`     ${g.replies[0].who}: ${g.replies[0].text}`]
        : g.replies.map((r) => `     • ${r.who}: ${r.text}`);
    return [head, ...body, `     <${g.permalink}|🔗 xem>`].join("\n");
  });
  return `👋 *Mention/reply mới* (${groups.length})\n\n${blocks.join("\n\n")}\n\n${DIGEST_FOOTER}`;
}

// ---- Lệnh chủ trả lời trong digest ----

export const ACK_PHRASES = ["ok", "ok e", "ok ae", "ok nhé", "👍", "🫰", "🤝", "💪", "👏"];

/** Chọn câu ack theo seed (channel:ts) — cùng thread luôn ra cùng câu, khác thread thì khác nhau. */
export function ackPhrase(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return ACK_PHRASES[h % ACK_PHRASES.length];
}

export interface OwnerCommandItem {
  n: number;
  text: string;
}

export interface OwnerCommand {
  kind: "ok_all" | "read_all" | "per_item" | "unknown";
  items?: OwnerCommandItem[];
}

// \b không dùng được ở đây: "cả" kết thúc bằng ký tự có dấu, không phải \w ASCII → \b không khớp.
const OK_ALL = /^ok[\s,]*(all|hết|het|tất cả|tat ca)(?!\p{L})/iu;
const READ_ALL =
  /^(ok|oke|okie|oki|👍|đọc hết|doc het|đã đọc|da doc|nắm rồi|nam roi|biết rồi|biet roi|xong|no|skip|bỏ qua|bo qua)([\s.!]*(rồi|roi|hết|het|nhé|nhe))*[\s.!]*$/i;
const BULLET = /^\s*(?:(\d{1,2})\s*[.):]|[-•*])\s*(.+?)\s*$/;

/** Đọc lệnh của chủ. Trả "unknown" khi không chắc → caller hỏi Haiku (không đoán bừa: đoán sai
 *  nghĩa là nhắn nhầm vào thread người khác bằng chính tên chủ). */
export function parseOwnerCommand(text: string, maxN: number): OwnerCommand {
  const raw = text.trim();
  if (!raw) return { kind: "unknown" };
  if (OK_ALL.test(raw)) return { kind: "ok_all" };

  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const bullets = lines.map((l) => l.match(BULLET)).filter(Boolean) as RegExpMatchArray[];
  if (bullets.length && bullets.length === lines.length) {
    const items: OwnerCommandItem[] = [];
    let auto = 0;
    for (const b of bullets) {
      const n = b[1] ? Number(b[1]) : ++auto;
      if (b[1]) auto = n;
      if (n >= 1 && n <= maxN && b[2]) items.push({ n, text: b[2] });
    }
    if (items.length) return { kind: "per_item", items };
  }

  if (lines.length === 1 && READ_ALL.test(raw)) return { kind: "read_all" };
  return { kind: "unknown" };
}

// ---- Người được giao ----

// Haiku hay trích ra đại từ thay vì tên ("e", "em", "ae", "mn") — đo thật 2026-09-12: 2/4 việc
// bắt được có assignee = "e". Gọi "E ơi," là hỏng giọng, nên lọc bỏ, thà không gọi tên.
const PRONOUN = /^(e|em|a|anh|ae|mn|mng|mọi người|moi nguoi|cả nhà|ca nha|team|các bạn|cac ban|bạn|ban)$/i;

/** Tên thật đầu tiên trong danh sách (bỏ đại từ). Không có → "" (câu nhắc sẽ không gọi tên). */
export function pickAssignee(assignees: string[]): string {
  return assignees.map((a) => a.trim()).find((a) => a && !PRONOUN.test(a)) ?? "";
}
