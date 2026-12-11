#!/usr/bin/env bun
// Slack client cho bot follow-up.
// - user_token (chủ): READS — search.messages, reactions.get, conversations.replies, chat.getPermalink, users.info
// - bot_token (bot): WRITE mặc định — chat.postMessage (thread + digest), reactions, join
// - user_token CHỈ ĐỌC: mọi lệnh ghi (post/reaction/join) đi bằng bot_token, call() chặn ghi bằng user_token.
// user_token tự refresh khi hết hạn (port từ slack-digest/pull-messages.ts).

import { splitForSlack } from "./format.ts";
import { loadConfig } from "./config.ts";
import { getSecrets, requireSecret, saveUserToken } from "./secrets.ts";

// Giữ kiểu export string để các caller cũ không đổi. Token mới là phần bắt buộc phải đọc lười:
// import lib/slack.ts vẫn chạy được trước khi người dùng làm `bun run setup`.
const config = loadConfig();
export const BOT_UID = config.bot.slackUserId; // bot user
export const OWNER_UID = config.owner.slackUserId; // Chủ workspace
export const OWNER_DM = config.channels.ownerDm; // DM chủ ↔ bot (chỉ để NHẬN tin, không dùng để báo)
export const DIGEST_CHANNEL = config.channels.digest; // Kênh bot báo cho chủ

const REPLY_ONLY = config.channels.replyOnly.split(",").map((c) => c.trim()).filter(Boolean);
/** Bot có được nhắn/react ở `channel` không. Kênh digest luôn được (đó là nơi báo chủ). */
export function canPostIn(channel: string): boolean {
  return !REPLY_ONLY.length || channel === DIGEST_CHANNEL || REPLY_ONLY.includes(channel);
}
/** Kênh bị chặn → chuyển nội dung định gửi về cho chủ, không nhắn vào kênh đó. */
async function divertToOwner(channel: string, text: string, ts?: string): Promise<void> {
  const link = ts ? ` <${await getPermalink(channel, ts)}|Mở thread>` : ` (<#${channel}>)`;
  await postToOwner(`🔕 *Chưa gửi* — kênh này bot không được nhắn.${link}\nNội dung định gửi:\n${text}`);
}

let USER_TOKEN: string | null = null;
let BOT_TOKEN: string | null = null;

function tokenFor(kind: "user" | "bot"): string {
  if (kind === "user") return USER_TOKEN ?? (USER_TOKEN = requireSecret("SLACK_USER_TOKEN"));
  return BOT_TOKEN ?? (BOT_TOKEN = requireSecret("SLACK_BOT_TOKEN"));
}

async function refreshUserToken(): Promise<void> {
  const secrets = getSecrets();
  if (!secrets.SLACK_REFRESH_TOKEN) throw new Error(`No refresh_token cho ${loadConfig().paths.keysBlock} — cần re-auth bot.`);
  const basic = Buffer.from(`${requireSecret("SLACK_CLIENT_ID")}:${requireSecret("SLACK_CLIENT_SECRET")}`).toString("base64");
  const r = await fetch("https://slack.com/api/oauth.v2.access", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${basic}` },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: secrets.SLACK_REFRESH_TOKEN }),
  });
  const j: any = await r.json();
  if (!j.ok) throw new Error(`Refresh user_token failed: ${j.error}`);
  USER_TOKEN = j.access_token;
  saveUserToken(j.access_token, j.refresh_token);
  console.log("[token] user_token refreshed");
}

type Params = Record<string, string>;

// setTimeout thay Bun.sleep: daemon chạy bằng Node (Bun's ws shim làm ping fail → reconnect loop).
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function call(
  token: "user" | "bot",
  method: string,
  params: Params,
  opts: { post?: boolean } = {},
  retries = 5
): Promise<any> {
  if (token === "user" && opts.post) throw new Error(`Slack ${method}: không ghi bằng user_token của chủ`);
  for (let i = 0; i < retries; i++) {
    const bearer = tokenFor(token);
    let r: Response;
    if (opts.post) {
      r = await fetch(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify(params),
      });
    } else {
      r = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, {
        headers: { Authorization: `Bearer ${bearer}` },
      });
    }
    if (r.status === 429) {
      await sleep(parseInt(r.headers.get("retry-after") || "5") * 1000);
      continue;
    }
    const j: any = await r.json();
    if (j.ok) return j;
    if (j.error === "ratelimited") {
      await sleep(5000);
      continue;
    }
    if (token === "user" && (j.error === "invalid_auth" || j.error === "token_expired")) {
      await refreshUserToken();
      continue;
    }
    return j; // trả error cho caller xử lý
  }
  throw new Error(`Slack ${method} failed sau ${retries} lần`);
}

// ---- Reads (user_token) ----

export interface SearchMatch {
  channelId: string;
  channelName: string;
  ts: string;
  user: string;
  text: string;
  permalink?: string;
  context?: string; // message xung quanh (previous/next) để router hiểu ngữ cảnh
}

/** Tìm mọi message mention bot trong 7 ngày qua (bất kỳ ai viết). */
export async function searchBotMentions(): Promise<SearchMatch[]> {
  const out: SearchMatch[] = [];
  let page = 1;
  for (; page <= 5; page++) {
    const j = await call("user", "search.messages", {
      query: `<@${BOT_UID}>`,
      count: "100",
      sort: "timestamp",
      page: String(page),
    });
    if (!j.ok) break;
    for (const m of j.messages?.matches ?? []) {
      const ctx = [m.previous_2?.text, m.previous?.text, m.next?.text, m.next_2?.text]
        .filter(Boolean)
        .join("\n");
      out.push({
        channelId: m.channel?.id,
        channelName: m.channel?.name || m.channel?.id,
        ts: m.ts,
        user: m.user,
        text: m.text ?? "",
        permalink: m.permalink,
        context: ctx || undefined,
      });
    }
    const pg = j.messages?.pagination;
    if (!pg || page >= (pg.page_count || 1)) break;
  }
  return out;
}

/** Tìm mọi message mention chủ (bất kỳ ai viết) trong `daysBack` ngày qua — dùng cho mentions-watch. */
export async function searchOwnerMentions(daysBack?: number): Promise<SearchMatch[]> {
  return searchByQuery(`<@${OWNER_UID}>${afterClause(daysBack)}`);
}

/** Tìm message do chính chủ viết trong `daysBack` ngày qua — để dò root thread cần theo dõi reply. */
export async function searchOwnerMessages(daysBack?: number): Promise<SearchMatch[]> {
  return searchByQuery(`from:<@${OWNER_UID}>${afterClause(daysBack)}`);
}

function afterClause(daysBack?: number): string {
  if (!daysBack) return "";
  const d = new Date(Date.now() - daysBack * 86400_000);
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return ` after:${iso}`;
}

async function searchByQuery(query: string): Promise<SearchMatch[]> {
  const out: SearchMatch[] = [];
  let page = 1;
  for (; page <= 5; page++) {
    const j = await call("user", "search.messages", { query, count: "100", sort: "timestamp", page: String(page) });
    if (!j.ok) break;
    for (const m of j.messages?.matches ?? []) {
      out.push({
        channelId: m.channel?.id,
        channelName: m.channel?.name || m.channel?.id,
        ts: m.ts,
        user: m.user,
        text: m.text ?? "",
        permalink: m.permalink,
      });
    }
    const pg = j.messages?.pagination;
    if (!pg || page >= (pg.page_count || 1)) break;
  }
  return out;
}

/** true nếu chủ đã thả reaction bất kỳ lên message gốc.
 *  Dùng conversations.replies (messages[0] = chính message gốc, có sẵn mảng `reactions`)
 *  chứ KHÔNG dùng reactions.get: cả user_token lẫn bot_token đều thiếu `reactions:read`,
 *  reactions.get trả missing_scope → hàm này im lặng luôn false (đóng-task-bằng-react chết). */
export async function ownerReacted(channel: string, ts: string): Promise<boolean> {
  const j = await call("user", "conversations.replies", { channel, ts, limit: "1" });
  if (!j.ok) {
    console.error(`ownerReacted ${channel}/${ts}: ${j.error}`);
    return false;
  }
  const root = (j.messages ?? []).find((m: any) => m.ts === ts);
  const reactions = root?.reactions ?? [];
  // Chỉ reaction của chủ mới đóng task — reaction ⏳/✅ của chính bot thì không.
  return reactions.some((rx: any) => (rx.users ?? []).includes(OWNER_UID));
}

export interface ThreadReply {
  ts: string;
  text: string;
}

// Prefix của các post TỰ ĐỘNG. Từ khi bot ghi bằng xoxb, post của bot mang user id bot nên đã bị
// filter `m.user === OWNER_UID` loại sẵn. Vẫn giữ prefix này để chặn post tự động ĐỜI xoxp còn nằm
// trong thread cũ (mang user id chủ) bị đọc nhầm thành reply deadline/done.
const AUTO_PREFIX = /^(📌|✅|⏰|🔔|🚨|💬|⚙️|🗒️|❓|⏳|⚠️)/u;

/** Các reply THỰC của chủ trong thread (bỏ message gốc + bỏ post tự động của bot). */
export async function ownerThreadReplies(channel: string, ts: string): Promise<ThreadReply[]> {
  const j = await call("user", "conversations.replies", { channel, ts, limit: "50" });
  if (!j.ok) return [];
  return (j.messages ?? [])
    .filter((m: any) => m.ts !== ts && m.user === OWNER_UID && m.text && !AUTO_PREFIX.test(m.text.trim()))
    .map((m: any) => ({ ts: m.ts, text: m.text as string }));
}

export interface OtherReply {
  ts: string;
  text: string;
  user: string;
}

export interface ThreadUpdate {
  rootText: string;
  rootUser: string;
  others: OtherReply[]; // reply của người khác sau `afterTs`
  ownerLatestTs: string | null; // reply MỚI NHẤT của chủ sau `afterTs` — tín hiệu đã vào thread, chốt sổ phần trước
  ownerLatestText: string; // nội dung câu đó → thành dòng của chủ cho vòng theo dõi kế tiếp
}

/** Một lượt quét thread: text gốc + reply mới của người khác + mốc chủ vừa reply. Gộp trong 1 call
 *  conversations.replies. `rootTs` là ts message chủ viết, có thể KHÔNG phải root thật của thread nếu
 *  chủ đăng giữa thread người khác mở — cùng giới hạn best-effort như ownerThreadReplies (API trả rỗng,
 *  không crash). */
export async function threadUpdate(
  channel: string,
  rootTs: string,
  afterTs: string
): Promise<ThreadUpdate | null> {
  const j = await call("user", "conversations.replies", { channel, ts: rootTs, limit: "100" });
  if (!j.ok) return null;
  const msgs: any[] = j.messages ?? [];
  const root = msgs.find((m) => m.ts === rootTs);
  const after = msgs.filter(
    (m: any) => m.ts !== rootTs && parseFloat(m.ts) > parseFloat(afterTs) && m.text
  );
  const ownerMsgs = after.filter((m: any) => m.user === OWNER_UID && !AUTO_PREFIX.test(m.text.trim()));
  return {
    rootText: root?.text ?? "",
    rootUser: root?.user ?? "",
    others: after
      .filter((m: any) => m.user && m.user !== OWNER_UID && m.user !== BOT_UID)
      .map((m: any) => ({ ts: m.ts, text: m.text as string, user: m.user as string })),
    ownerLatestTs: ownerMsgs.length ? (ownerMsgs[ownerMsgs.length - 1].ts as string) : null,
    ownerLatestText: ownerMsgs.length ? (ownerMsgs[ownerMsgs.length - 1].text as string) : "",
  };
}

/** Post reply trong thread AS ELON (xoxb). Tin dài tự tách thành nhiều message.
 *  Trả {ok,error} theo mẩu ĐẦU TIÊN để caller fallback DM nếu fail
 *  (bot chưa là member channel → not_in_channel). */
/** Câu từ chối cố định khi người khác tag bot — gửi ở MỌI kênh (HaiBM chốt 17/11/2026), bỏ qua cổng replyOnly. */
export async function postThreadAnyChannel(channel: string, ts: string, text: string): Promise<{ ok: boolean; error?: string }> {
  const j = await call("bot", "chat.postMessage", { channel, thread_ts: ts, text, unfurl_links: "false" } as any, { post: true });
  return { ok: !!j.ok, error: j.error };
}

export async function postThread(channel: string, ts: string, text: string): Promise<{ ok: boolean; error?: string }> {
  const parts = splitForSlack(text);
  if (!parts.length) return { ok: true };
  if (!canPostIn(channel)) {
    await divertToOwner(channel, text, ts);
    return { ok: true };
  }
  let first: { ok: boolean; error?: string } = { ok: true };
  for (const [i, part] of parts.entries()) {
    const j = await call(
      "bot",
      "chat.postMessage",
      { channel, thread_ts: ts, text: part, unfurl_links: "false" } as any,
      { post: true }
    );
    if (i === 0) {
      first = { ok: !!j.ok, error: j.error };
      if (!j.ok) return first; // mẩu đầu fail → caller lo fallback, đừng spam tiếp
    } else if (!j.ok) console.error(`postThread phần ${i + 1}/${parts.length}: ${j.error}`);
  }
  return first;
}

// ---- Bot-identity actions (bot_token): reaction + join. Tách khỏi chủ để tránh tự-đóng-task. ----
export async function botReact(channel: string, ts: string, name: string): Promise<void> {
  if (!canPostIn(channel)) return;
  const j = await call("bot", "reactions.add", { channel, timestamp: ts, name }, { post: true });
  if (!j.ok && j.error !== "already_reacted" && j.error !== "not_in_channel")
    console.error(`botReact ${name}: ${j.error}`);
}
export async function botUnreact(channel: string, ts: string, name: string): Promise<void> {
  await call("bot", "reactions.remove", { channel, timestamp: ts, name }, { post: true });
}
export async function botJoin(channel: string): Promise<void> {
  if (!channel.startsWith("C")) return;
  const j = await call("bot", "conversations.join", { channel }, { post: true });
  if (!j.ok && j.error !== "already_in_channel") console.error(`botJoin ${channel}: ${j.error}`);
}
/**
 * Post AS ELON kèm Block Kit. `text` chỉ là fallback cho notification.
 * KHÔNG tách tin như botPost: block đã có cấu trúc riêng, cắt đôi là vỡ layout —
 * bên gọi phải tự giới hạn độ dài (Slack cho tối đa 50 block / tin).
 */
export async function botPostBlocks(channel: string, text: string, blocks: unknown[], threadTs?: string): Promise<void> {
  if (!canPostIn(channel)) return divertToOwner(channel, text, threadTs);
  const p: any = { channel, text, blocks, unfurl_links: "false" };
  if (threadTs) p.thread_ts = threadTs;
  const j = await call("bot", "chat.postMessage", p, { post: true });
  if (!j.ok) throw new Error(`botPostBlocks: ${j.error}`);
}

/** Post AS ELON (bot) — dùng cho trợ lý hội thoại trong DM. Tin dài tự tách. */
export async function botPost(channel: string, text: string, threadTs?: string): Promise<void> {
  if (!canPostIn(channel)) return divertToOwner(channel, text, threadTs);
  for (const part of splitForSlack(text)) {
    const p: any = { channel, text: part, unfurl_links: "false" };
    if (threadTs) p.thread_ts = threadTs;
    const j = await call("bot", "chat.postMessage", p, { post: true });
    if (!j.ok) throw new Error(`botPost: ${j.error}`);
  }
}

/** Ngữ cảnh thread (text các message khác, bỏ message gốc) — đọc bằng user_token. */
export async function threadContext(channel: string, threadTs: string, excludeTs: string): Promise<string | null> {
  if (!threadTs) return null;
  const j = await call("user", "conversations.replies", { channel, ts: threadTs, limit: "100" });
  if (!j.ok) return null;
  const lines: string[] = [];
  for (const m of j.messages ?? []) {
    if (m.ts === excludeTs || !m.text) continue;
    lines.push(`${m.user ? await userName(m.user) : m.username || "bot"}: ${m.text}`);
  }
  if (!lines.length) return null;
  const all = lines.join("\n");
  // Giữ tin gốc + phần mới nhất: thread dài thì đoạn giữa ít liên quan nhất.
  return all.length <= 6000 ? all : `${lines[0].slice(0, 1500)}\n…\n${all.slice(-4500)}`;
}

/** Reply đóng task: chủ nói done/xong/finish HOẶC bảo dừng theo dõi (stop fu, thôi fu, huỷ fu…)
 *  + có mention bot. "stop fu" trước đây rơi vào luật "fu = FOLLOW_UP" nên chính câu bảo DỪNG
 *  lại đẻ ra task mới (case #sam-daily-digest 2026-08-12) — giờ nó đóng task. */
export const STOP_KW = /\b(stop|cancel|halt)\b|dừng|ngừng|thôi (fu|follow|theo dõi|nhắc)|huỷ|hủy|bỏ (fu|follow|theo dõi|qua đi)/i;
export function isDoneReply(text: string): boolean {
  const kw = /\b(done|finish|finished)\b|xong|hoàn thành/i;
  return (kw.test(text) || STOP_KW.test(text)) && text.includes(`<@${BOT_UID}>`);
}

export async function getPermalink(channel: string, ts: string): Promise<string> {
  const j = await call("user", "chat.getPermalink", { channel, message_ts: ts });
  return j.ok ? j.permalink : `https://${loadConfig().workspace.domain}/archives/${channel}/p${ts.replace(".", "")}`;
}

const userCache = new Map<string, string>();
export async function userName(id: string): Promise<string> {
  if (userCache.has(id)) return userCache.get(id)!;
  const j = await call("user", "users.info", { user: id });
  const name = j.ok
    ? j.user?.profile?.display_name || j.user?.real_name || j.user?.name || id
    : id;
  userCache.set(id, name);
  return name;
}

// BOT_DRY=1 → mọi lượt GỬI chỉ in ra stdout. ELON_DRY vẫn là alias tương thích. Có để test luồng "nói bằng tên chủ" mà không
// nhắn nhầm vào thread của người thật; không ảnh hưởng đường đọc.
const DRY = (process.env.BOT_DRY ?? process.env.ELON_DRY) === "1";

// ---- Writes: AS BOT (bot_token/xoxb). Cố ý KHÁC default xoxp của CLAUDE.md —
// bot là danh tính riêng, không giả danh chủ. ----

/** Báo chủ: post vào digest channel (KHÔNG DM nữa), luôn mention chủ để nhận notify. */
export async function postToOwner(text: string): Promise<string> {
  const body = text.includes(`<@${OWNER_UID}>`) ? text : `<@${OWNER_UID}> ${text}`;
  if (DRY) {
    console.log(`\n--- [DRY] postToOwner ---\n${body}\n-----------------------\n`);
    return "dry.0";
  }
  let firstTs = "";
  for (const part of splitForSlack(body)) {
    const j = await call("bot", "chat.postMessage", { channel: DIGEST_CHANNEL, text: part, unfurl_links: "false" } as any, {
      post: true,
    });
    if (!j.ok) throw new Error(`chat.postMessage failed: ${j.error}`);
    if (!firstTs) firstTs = j.ts as string;
  }
  return firstTs;
}

/** Có ai (không phải chủ/bot) nhắn trong `channel` sau `afterTs` không — dùng cho DM, nơi người ta
 *  trả lời bằng message mới chứ không phải reply trong thread. */
export async function anyOtherMessageAfter(channel: string, afterTs: string): Promise<boolean> {
  const j = await call("user", "conversations.history", { channel, oldest: afterTs, limit: "20" });
  if (!j.ok) return false;
  return (j.messages ?? []).some(
    (m: any) => m.user && m.user !== OWNER_UID && m.user !== BOT_UID && m.text && parseFloat(m.ts) > parseFloat(afterTs)
  );
}

/** Lệnh chủ gõ trong digest sau `afterTs`: cả tin top-level lẫn reply dưới digest
 *  (`digestTs`) — chủ trả lời kiểu nào cũng bắt được. Chỉ lấy tin của CHÍNH chủ. */
export async function ownerCommands(afterTs: string, digestTs?: string | null): Promise<ThreadReply[]> {
  const out: ThreadReply[] = [];
  const take = (msgs: any[]) => {
    for (const m of msgs) {
      if (m.user !== OWNER_UID || !m.text) continue;
      if (parseFloat(m.ts) <= parseFloat(afterTs || "0")) continue;
      if (AUTO_PREFIX.test(m.text.trim())) continue;
      out.push({ ts: m.ts, text: m.text as string });
    }
  };
  const h = await call("user", "conversations.history", {
    channel: DIGEST_CHANNEL,
    oldest: afterTs || "0",
    limit: "50",
  });
  if (h.ok) take(h.messages ?? []);
  if (digestTs) {
    const r = await call("user", "conversations.replies", { channel: DIGEST_CHANNEL, ts: digestTs, limit: "50" });
    if (r.ok) take((r.messages ?? []).filter((m: any) => m.ts !== digestTs));
  }
  const seen = new Set<string>();
  return out
    .filter((m) => (seen.has(m.ts) ? false : (seen.add(m.ts), true)))
    .sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts));
}
