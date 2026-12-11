#!/usr/bin/env bun
// Bot follow-up (Stage 1 — poll ≤30', mọi giao tiếp bot→chủ qua DM).
//   heartbeat  : scan mention bot MỚI → Haiku phân luồng → xử lý; nhắc mốc 80/100/120%; giải quyết deadline
//   digest     : 08:45 — digest follow-up đang mở + flush channel-wide (<!channel>) gom trong ngày
//   checklist  : 18:00 — checklist ngắn + link
//   mentions   : mỗi 30' — mention chủ / reply message của chủ do người khác viết → gom theo thread,
//                đánh số, báo ngay; riêng broadcast <!channel> gom vào digest 08:45 (1 lần/ngày)
//   inbox      : mỗi 5' — đọc lệnh chủ trả lời trong digest ("ok all" / bullet theo số /
//                "đọc hết rồi") rồi nhắn vào từng thread AS SAM (xoxp)
//   nudge      : giờ hành chính — việc chủ giao kèm hạn mà 24h chưa ai hồi âm → nhắc nhẹ (bằng tài khoản bot)
//   scan       : dry-run (chỉ phân luồng + in, KHÔNG execute/ack/save)
//
// 5 luồng: FOLLOW_UP / REMIND_ME (track+nhắc) · ACTION_NOW / QUESTION (execute 1 lần) · IGNORE.

import {
  searchBotMentions,
  searchOwnerMentions,
  searchOwnerMessages,
  threadUpdate,
  anyOtherMessageAfter,
  ownerCommands,
  postThread,
  postThreadAnyChannel,
  botPost,
  botReact,
  ownerReacted,
  ownerThreadReplies,
  isDoneReply,
  threadContext,
  STOP_KW,
  getPermalink,
  userName,
  postToOwner,
  canPostIn,
  OWNER_UID,
  BOT_UID,
  DIGEST_CHANNEL,
  type SearchMatch,
} from "./lib/slack.ts";
import { routeMention, parseDeadlineReply, executeMention, answerForOwner, recurringTip, EXEC_TIMEOUT_MIN } from "./lib/route.ts";
import { thresholds, deadlineToMs, deadlineLabel, inBusinessHours, NUDGE_AFTER_MS } from "./lib/parse.ts";
import { load, save, openTasks, drainInbox, CLOSE_MARKER, type Task, type Store } from "./lib/store.ts";
import { baseRecord, buildFollowup } from "./lib/task.ts";
import { loadRecurring, saveRecurring, dueTimes, markSent, scheduleLabel } from "./lib/recurring.ts";
import {
  load as loadMentions,
  save as saveMentions,
  pruneThreads,
  isChannelWide,
  type ChannelWideItem,
  type WatchedThread,
  type DigestItem,
} from "./lib/mentionsStore.ts";
import {
  load as loadAssign,
  save as saveAssign,
  openAssignments,
  nudgeIsLive,
} from "./lib/assignmentsStore.ts";
import {
  renderDigest,
  parseOwnerCommand,
  ackPhrase,
  shortText,
  pickAssignee,
  type RenderGroup,
} from "./lib/mentionsFormat.ts";
import { summarizeOwnerLines, classifyCommand, detectAssignments, draftNudge } from "./lib/replyIntent.ts";
import { assertConfigured, loadConfig } from "./lib/config.ts";
import { persona } from "./lib/persona.ts";

const NOW = Date.now();
const SIX_H = 6 * 3600_000;
const cmd = process.argv[2] || "heartbeat";
const config = loadConfig();
assertConfigured(config);
const { ownerName, botName, addressOwner, selfRef } = persona();
const workspaceDomain = config.workspace.domain;

function log(msg: string) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function humanLeft(deadlineMs: number): string {
  const d = deadlineMs - NOW;
  const abs = Math.abs(d);
  const days = Math.floor(abs / 86400000);
  const hours = Math.floor((abs % 86400000) / 3600000);
  const body = days > 0 ? `${days} ngày ${hours}h` : `${hours}h`;
  return d >= 0 ? `còn ${body}` : `quá hạn ${body}`;
}

function assigneeStr(t: Task): string {
  if (t.lane === "REMIND_ME") return `${addressOwner} (${ownerName})`;
  if (!t.assignees.length) return "(chưa giao ai)";
  return t.assignees.map((a) => `@${a.name}`).join(", ");
}

/** Reply trong thread nơi việc được giao; không post được (bot chưa vào channel) → báo kênh digest. */
async function replyInSource(channel: string, threadTs: string, text: string): Promise<void> {
  const r = await postThread(channel, threadTs, text);
  if (!r.ok) {
    log(`postThread fail (${r.error}) → báo kênh digest`);
    await postToOwner(text);
  }
}

/** Search trả reply thì permalink có ?thread_ts= — reply vào thread gốc chứ không mở thread con. */
function sourceThreadTs(ts: string, permalink: string): string {
  return /[?&]thread_ts=([\d.]+)/.exec(permalink)?.[1] ?? ts;
}

/** Mention nằm trong thread → đọc cả thread (search chỉ kèm vài tin kề bên trong channel, không có reply). */
async function mentionContext(m: SearchMatch, permalink: string): Promise<string | null> {
  const ctx = (await threadContext(m.channelId, sourceThreadTs(m.ts, permalink), m.ts)) ?? m.context ?? null;
  // Tên hiển thị của chủ (vd "Hai BM (Voi Con)") khác ownerName → model tưởng 2 người khác nhau.
  const ownerDisplay = await userName(OWNER_UID);
  return ctx && ownerDisplay !== ownerName ? ctx.replaceAll(`${ownerDisplay}:`, `${ownerName}:`) : ctx;
}

/** Ai cần được tag khi nhắc: cả channel, người được giao, hoặc chủ. */
function reminderTarget(t: Task): string {
  if (t.notifyAll) return "<!channel>";
  if (t.lane === "FOLLOW_UP" && t.assignees.length) return t.assignees.map((a) => `<@${a.id}>`).join(" ");
  return `<@${OWNER_UID}>`;
}

/** Deep-link Slack luôn có (dựng lại từ channel+ts nếu permalink rỗng). */
function deepLink(t: Task): string {
  return t.permalink && t.permalink.startsWith("http")
    ? t.permalink
    : `https://${workspaceDomain}/archives/${t.channel}/p${t.ts.replace(".", "")}`;
}

/** "YYYY-MM-DD (T2)" — mốc hôm nay cho Haiku suy deadline tương đối. */
function todayStr(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const wd = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"][d.getDay()];
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} (${wd})`;
}

// ==================== SCAN + PHÂN LUỒNG ====================
async function scan(s: Store, dry = false): Promise<void> {
  const matches = await searchBotMentions();
  for (const m of matches) {
    if (!m.user || m.user === BOT_UID) continue;
    if (!isRecentTs(m.ts)) continue;
    const id = `${m.channelId}:${m.ts}`;
    if (s.tasks[id]) continue; // đã xử lý
    if (m.user !== OWNER_UID) {
      await declineNonOwner(s, id, m, dry);
      continue;
    }

    const createdMs = Math.round(parseFloat(m.ts) * 1000);
    const route = await routeMention(m.text, m.context ?? null);
    if (!route) {
      log(`route FAIL: ${m.text.slice(0, 60)}`);
      if (dry) continue;
      const permalink = m.permalink || (await getPermalink(m.channelId, m.ts));
      await postToOwner(`⚠️ ${botName} chưa phân loại được mention này — ${addressOwner} xem giúp: <${permalink}|Mở>`);
      s.tasks[id] = baseRecord(id, m.channelId, m.ts, createdMs, "IGNORE", permalink, "route-error");
      continue;
    }
    log(`route ${route.lane}: ${route.content.slice(0, 60)}`);

    const permalink = m.permalink || (await getPermalink(m.channelId, m.ts));

    // ---- IGNORE: chỉ im với lệnh dừng theo dõi; tán gẫu vẫn trả lời như QUESTION ----
    if (route.lane === "IGNORE" && STOP_KW.test(m.text)) {
      if (!dry) {
        s.tasks[id] = baseRecord(id, m.channelId, m.ts, createdMs, "IGNORE", permalink, "ignored");
        const stopped = stopRecurring(m.channelId, sourceThreadTs(m.ts, permalink));
        if (stopped) await replyInSource(m.channelId, sourceThreadTs(m.ts, permalink), `🛑 Đã dừng lịch nhắc: ${stopped}`);
        else await botReact(m.channelId, m.ts, "see_no_evil");
      }
      continue;
    }

    // ---- RECURRING: đặt lịch nhắc lặp ----
    if (route.lane === "RECURRING" && route.times.length) {
      if (dry) {
        log(`  would schedule ${route.times.join(",")} days=${route.days.join(",")}`);
        continue;
      }
      const threadTs = sourceThreadTs(m.ts, permalink);
      const all = loadRecurring();
      all[id] = {
        id,
        channel: m.channelId,
        threadTs,
        content: route.content,
        times: route.times,
        days: route.days.length ? route.days : [1, 2, 3, 4, 5],
        notifyAll: route.notify_all,
        active: true,
        lastSent: {},
        createdAt: new Date().toISOString(),
      };
      saveRecurring(all);
      await replyInSource(
        m.channelId,
        threadTs,
        `📅 Đã đặt lịch nhắc ${all[id].notifyAll ? "cả channel" : addressOwner}: *${scheduleLabel(all[id])}*\n> ${route.content}\nDừng: reply "dừng nhắc" kèm @${botName} trong thread này.`
      );
      s.tasks[id] = baseRecord(id, m.channelId, m.ts, createdMs, "RECURRING", permalink, "scheduled");
      continue;
    }

    // ---- ACTION_NOW / QUESTION: execute 1 lần ----
    if (route.lane === "ACTION_NOW" || route.lane === "QUESTION" || route.lane === "IGNORE") {
      if (dry) {
        log(`  would execute (${route.model_override === "opus" ? "opus" : "sonnet"})`);
        continue;
      }
      const tier = route.model_override === "opus" ? "opus" : "sonnet";
      const who = (t: string) => t.replaceAll(`<@${BOT_UID}>`, `(bạn)`).replaceAll(`<@${OWNER_UID}>`, `@${ownerName}`);
      const ctx = await mentionContext(m, permalink);
      const result = await executeMention(who(m.text), ctx ? who(ctx) : null, tier);
      await replyInSource(m.channelId, sourceThreadTs(m.ts, permalink), result.text);
      if (result.timedOut) log(`  TIMEOUT ${tier} sau ${EXEC_TIMEOUT_MIN} phút, đã báo Sam`);
      const lane = route.lane === "IGNORE" ? "QUESTION" : route.lane;
      const rec = baseRecord(id, m.channelId, m.ts, createdMs, lane, permalink, "executed");
      rec.content = route.content;
      s.tasks[id] = rec;
      continue;
    }

    // ---- #sam-daily-digest: KHÔNG track ----
    // Đây là kênh bot BÁO CÁO cho chủ, nên track ở đây là tự nhìn thấy mình: chủ gõ luật/hướng dẫn
    // kèm mention bot → đẻ task không hạn → digest 08:45 + checklist 18:00 lôi ra lại mỗi ngày, không bao
    // giờ đóng (Sam báo loop 2026-09-12). Lane ACTION_NOW/QUESTION ở trên vẫn chạy vì chỉ chạy 1 lần.
    if (m.channelId === DIGEST_CHANNEL) {
      log(`  bỏ track (#sam-daily-digest, chống loop): ${route.content.slice(0, 50)}`);
      if (!dry) {
        s.tasks[id] = baseRecord(id, m.channelId, m.ts, createdMs, "IGNORE", permalink, "no-track-in-sam-channel");
        await botReact(m.channelId, m.ts, "see_no_evil");
      }
      continue;
    }

    // ---- FOLLOW_UP / REMIND_ME: track + nhắc ----
    const rec = await buildFollowup(id, m, createdMs, route, permalink, sourceThreadTs(m.ts, permalink));
    if (dry) {
      log(`  track ${route.lane} | ${assigneeStr(rec)} | ${rec.needsDeadline ? "CHỜ HẠN" : rec.deadlineLabel}`);
      continue;
    }
    s.tasks[id] = rec;
    await sendAck(rec);
  }
}

/** HaiBM chốt 17/11/2026: người khác tag bot → chỉ đáp 1 câu cố định, không làm việc. Bỏ qua bot khác (tránh 2 bot đáp nhau). */
async function declineNonOwner(s: Store, id: string, m: SearchMatch, dry: boolean) {
  const author = await userName(m.user);
  const permalink = m.permalink || (await getPermalink(m.channelId, m.ts));
  const rec = baseRecord(id, m.channelId, m.ts, Math.round(parseFloat(m.ts) * 1000), "IGNORE", permalink, "ignored");
  rec.content = `(${author}) ${m.text.slice(0, 80)}`;
  if (dry) return;
  if (/\b(bot|agent)\b|_bot|bot_/i.test(author)) {
    s.tasks[id] = { ...rec, doneReason: "other-bot" };
    return;
  }
  const text = `<@${m.user}> Em chỉ nhận việc do anh ${ownerName} giao thôi ạ. Anh/chị cần gì thì nhắn trực tiếp anh ${ownerName} giúp em nhé ạ.`;
  const r = await postThreadAnyChannel(m.channelId, sourceThreadTs(m.ts, permalink), text);
  if (!r.ok) log(`declineNonOwner FAIL ${id}: ${r.error}`);
  s.tasks[id] = { ...rec, doneReason: "declined-non-owner" };
  log(`từ chối mention của ${author}`);
}

/** Người khác tag bot → trả lời thay chủ (noTools), cần chủ thì tag chủ. Bỏ qua tài khoản bot khác để tránh 2 bot đáp nhau vô hạn. */
async function replyForOwner(s: Store, id: string, m: SearchMatch, dry: boolean) {
  const author = await userName(m.user);
  const permalink = m.permalink || (await getPermalink(m.channelId, m.ts));
  const rec = baseRecord(id, m.channelId, m.ts, Math.round(parseFloat(m.ts) * 1000), "QUESTION", permalink, "executed");
  rec.content = `(${author}) ${m.text.slice(0, 80)}`;
  if (/\b(bot|agent)\b|_bot|bot_/i.test(author)) {
    log(`bỏ qua mention từ bot khác: ${author}`);
    if (!dry) {
      s.tasks[id] = { ...rec, status: "ignored", doneReason: "other-bot" };
      await botReact(m.channelId, m.ts, "see_no_evil");
    }
    return;
  }
  log(`trả lời thay chủ cho ${author}: ${m.text.slice(0, 60)}`);
  if (dry) return;
  if (!canPostIn(m.channelId)) {
    await postToOwner(`🔔 ${author} tag ${botName} — ${selfRef} không trả lời ở kênh này: <${permalink}|Mở>\n> ${m.text.slice(0, 300)}`);
    s.tasks[id] = { ...rec, doneReason: "notified-owner" };
    return;
  }
  const who = (t: string) => t.replaceAll(`<@${BOT_UID}>`, `(bạn)`).replaceAll(`<@${OWNER_UID}>`, `@${ownerName}`);
  const ctx = await mentionContext(m, permalink);
  const answer = await answerForOwner(who(m.text), ctx ? who(ctx) : null, author, `<@${OWNER_UID}>`);
  await replyInSource(m.channelId, sourceThreadTs(m.ts, permalink), `<@${m.user}> ${answer}`);
  s.tasks[id] = rec;
}

/** Tắt mọi lịch lặp giao trong thread này; trả nhãn lịch đã tắt (rỗng nếu không có). */
function stopRecurring(channel: string, threadTs: string): string {
  const all = loadRecurring();
  const hit = Object.values(all).filter((r) => r.active && r.channel === channel && r.threadTs === threadTs);
  for (const r of hit) r.active = false;
  if (hit.length) saveRecurring(all);
  return hit.map((r) => `${scheduleLabel(r)} — ${r.content}`).join("; ");
}

async function sendRecurring() {
  const all = loadRecurring();
  const now = new Date();
  let changed = false;
  for (const r of Object.values(all)) {
    for (const time of dueTimes(r, now)) {
      const target = r.notifyAll ? "<!channel>" : `<@${OWNER_UID}>`;
      const tip = r.tipTopic ? await recurringTip(r.tipTopic, r.recentTips ?? []).catch(() => null) : null;
      if (tip) r.recentTips = [...(r.recentTips ?? []), tip].slice(-30);
      try {
        await botPost(r.channel, `${target} ⏰ ${r.content}${tip ? `\n${tip}` : ""}`);
        log(`→ nhắc lặp ${time}: ${r.content.slice(0, 50)}`);
      } catch (e: any) {
        log(`nhắc lặp fail (${e?.message || e})`);
      }
      markSent(r, time, now);
      changed = true;
    }
  }
  if (changed) saveRecurring(all);
}

async function sendAck(t: Task) {
  const who = t.notifyAll ? "cả channel" : assigneeStr(t);
  const text = t.needsDeadline
    ? `📌 *Đã ghi nhận* — ${t.content}\n• Nhắc: ${who}\n` +
      `<@${OWNER_UID}> ${addressOwner} reply deadline ngay trong thread này giúp ${selfRef}. Sau 6h không có → ${selfRef} tạm dùng *+2 ngày (${t.deadlineLabel})*.`
    : `📌 *Đã ghi nhận* — ${t.content}\n• Nhắc: ${who}\n• Deadline: ${t.deadlineLabel}${t.deadlineConfidence === "inferred" ? ` (${selfRef} suy ra)` : ""}\n` +
      `Huỷ: react ❌ hoặc reply "done/xong" kèm @${botName}.`;
  await replyInSource(t.channel, t.threadTs ?? t.ts, text);
}

/** Nạp inbox của daemon vào store. Dòng CLOSE_MARKER = lệnh đóng task đã có,
 *  KHÔNG phải task mới — đọc tuần tự nên task tạo trước, lệnh đóng sau, đúng thứ tự. */
function drainInboxInto(s: Store): void {
  for (const t of drainInbox()) {
    if (t.doneReason === CLOSE_MARKER) {
      const cur = s.tasks[t.id];
      if (cur && cur.status === "open") {
        cur.status = "done";
        cur.doneReason = "thread-comment";
        cur.doneAt = t.doneAt;
        log(`✓ đóng (daemon realtime): ${cur.content.slice(0, 50)}`);
      }
      continue; // marker không bao giờ tạo task mới
    }
    if (!s.tasks[t.id]) s.tasks[t.id] = t;
  }
}

// ==================== HEARTBEAT ====================
async function heartbeat() {
  const s = load();
  if (await ensureSeeded(s)) return;
  // Nhắc lặp chạy TRƯỚC: pm2 cron_restart mỗi phút, để sau scan/trả lời mention thì bị trễ hoặc bị cắt ngang.
  await sendRecurring();
  // nạp task daemon (real-time) đã bắt vào tasks.json
  drainInboxInto(s);
  await scan(s); // lưới an toàn cho mention daemon bỏ sót

  for (const t of openTasks(s)) {
    if (!isRecentTs(t.ts)) continue;
    // Đọc thread GỐC (t.threadTs) khi mention là reply: chủ thường react ✅ / gõ "done" ở
    // message gốc chứ không phải đúng cái reply đã sinh ra task. Chỉ tính reply SAU khi task
    // được tạo — reply cũ hơn không thể là lệnh đóng việc chưa giao.
    const root = t.threadTs ?? t.ts;
    const replies = (await ownerThreadReplies(t.channel, root)).filter(
      (r) => parseFloat(r.ts) > parseFloat(t.ts)
    );

    // 1. đóng task?
    const reacted =
      (await ownerReacted(t.channel, t.ts)) || (root !== t.ts && (await ownerReacted(t.channel, root)));
    if (reacted || replies.some((r) => isDoneReply(r.text))) {
      t.status = "done";
      t.doneReason = reacted ? "reaction" : "thread-comment";
      t.doneAt = new Date().toISOString();
      log(`✓ done: ${t.content.slice(0, 50)}`);
      continue;
    }

    // 2. giải quyết deadline nếu đang chờ
    if (t.needsDeadline) {
      const resolved = await resolveDeadline(t, replies);
      if (!resolved) continue; // vẫn chờ → chưa nhắc mốc
    }

    // 3. mốc nhắc
    const th = thresholds(t.createdMs, t.deadlineMs);
    const stages = [
      { key: "80", at: th.t80 },
      { key: "100", at: th.t100 },
      { key: "120", at: th.t120 },
    ];
    const due = stages.filter((x) => NOW >= x.at && !t.remindersSent.includes(x.key));
    if (!due.length) continue;
    await sendReminder(t, due[due.length - 1].key);
    for (const x of due) if (!t.remindersSent.includes(x.key)) t.remindersSent.push(x.key);
  }

  save(s);
  log(`heartbeat xong — ${openTasks(s).length} task mở`);
}

/** Trả true nếu deadline đã được chốt (chủ trả lời hoặc hết 6h). */
async function resolveDeadline(t: Task, replies: { ts: string; text: string }[]): Promise<boolean> {
  const candidate = [...replies].reverse().find((r) => !isDoneReply(r.text));
  if (candidate && candidate.ts !== t.deadlineReplyChecked) {
    t.deadlineReplyChecked = candidate.ts;
    const dlStr = await parseDeadlineReply(candidate.text);
    const ms = deadlineToMs(dlStr);
    if (ms) {
      t.deadlineMs = ms;
      t.deadlineLabel = deadlineLabel(ms);
      t.deadlineConfidence = "explicit";
      t.needsDeadline = false;
      await replyInSource(t.channel, t.threadTs ?? t.ts, `✅ Đã cập nhật deadline: *${t.deadlineLabel}* — ${t.content}`);
      return true;
    }
  }
  if (NOW - (t.deadlineAskedAt ?? t.createdMs) >= SIX_H) {
    t.needsDeadline = false; // chốt mặc định +2 ngày (deadlineMs đã set sẵn)
    await replyInSource(
      t.channel,
      t.threadTs ?? t.ts,
      `⏳ Không thấy ${addressOwner} phản hồi hạn — ${selfRef} dùng mặc định *+2 ngày (${t.deadlineLabel})* cho: ${t.content}`
    );
    return true;
  }
  return false;
}

async function sendReminder(t: Task, stage: string) {
  let head: string;
  if (stage === "80") head = `⏰ *Sắp tới hạn* (${humanLeft(t.deadlineMs)})`;
  else if (stage === "100") head = `🔔 *Đến hạn*`;
  else head = `🚨 *QUÁ HẠN* (${humanLeft(t.deadlineMs)})`;
  const text = `${reminderTarget(t)} ${head}: ${t.content}\n• Deadline: ${t.deadlineLabel} · <${deepLink(t)}|xem thread>`;
  try {
    await botPost(t.channel, text);
  } catch (e: any) {
    log(`nhắc trong channel fail (${e?.message || e}) → báo kênh digest`);
    await postToOwner(text);
  }
  log(`→ reminder P${stage}: ${t.content.slice(0, 50)}`);
}

// ==================== MENTIONS/REPLIES WATCH (mỗi 30') ====================
// "fu tất cả message mention anh, hoặc reply lại message của a" (Sam 2026-09-12) + luật bổ sung
// cùng ngày: gom THEO THREAD và ĐÁNH SỐ — dòng chủ rồi mới tới người trả lời (1 người thì
// 1 dòng, nhiều người thì gạch đầu dòng). Chủ reply thẳng vào thread nào thì thread đó CHỐT SỔ:
// phần cũ coi như đã đọc, chỉ gom tiếp những gì nói SAU câu anh vừa nói, rồi lặp lại vòng đó.
// Khác heartbeat (mention bot do chính chủ viết, có deadline, track task) — đây là mention/reply
// chủ do NGƯỜI KHÁC viết: chỉ báo, không nhắc mốc. State riêng: data/mentions.json.
const MENTIONS_LOOKBACK_DAYS = 2; // giới hạn search.messages — bound cost; thread tự prune riêng ở 24h
// HaiBM chốt 17/11/2026: chỉ xử lý tin trong 2 ngày gần nhất, cũ hơn bỏ qua hết (mention, giao việc, task, nhắc).
const isRecentTs = (ts: string): boolean => NOW - parseFloat(ts) * 1000 <= MENTIONS_LOOKBACK_DAYS * 86400_000;

interface PendingGroup {
  thread: WatchedThread;
  replies: { who: string; text: string }[];
  permalink: string;
}

async function mentionsScan() {
  const s = loadMentions();
  const firstRun = !s.seeded;
  const bufferNew: ChannelWideItem[] = [];
  const pending: PendingGroup[] = [];
  const byKey = new Map<string, WatchedThread>();
  for (const t of pruneThreads(s.threads, NOW)) byKey.set(`${t.channel}:${t.rootTs}`, t);

  // 1. Mention chủ do người khác viết — bỏ bot, bỏ digest (bot tự mention chủ ở đó
  //    trong mọi tin báo — không lọc sẽ tạo vòng lặp tự-thấy-mình), bỏ chính chủ tự nhắc mình.
  const mentionMatches = await searchOwnerMentions(MENTIONS_LOOKBACK_DAYS);
  let maxMentionTs = s.lastMentionTs;
  for (const m of mentionMatches) {
    if (parseFloat(m.ts) > parseFloat(maxMentionTs)) maxMentionTs = m.ts;
    if (parseFloat(m.ts) <= parseFloat(s.lastMentionTs)) continue;
    if (!isRecentTs(m.ts)) continue;
    if (m.user === OWNER_UID || m.user === BOT_UID || m.channelId === DIGEST_CHANNEL) continue;
    if (firstRun) continue; // seed: chỉ chốt mốc, không báo lịch sử
    const who = await userName(m.user);
    const permalink = m.permalink || (await getPermalink(m.channelId, m.ts));
    if (isChannelWide(m.text)) {
      bufferNew.push({
        channel: m.channelId,
        channelName: m.channelName,
        ts: m.ts,
        user: m.user,
        userName: who,
        text: m.text,
        permalink,
        kind: "mention",
      });
      continue;
    }
    const thread: WatchedThread = {
      channel: m.channelId,
      channelName: m.channelName,
      rootTs: m.ts,
      rootText: m.text,
      kind: "mention",
      lastCheckedTs: m.ts,
      lastActivityMs: NOW,
    };
    byKey.set(`${m.channelId}:${m.ts}`, thread); // theo dõi tiếp để bắt reply sau đó trong cùng thread
    pending.push({ thread, replies: [{ who, text: shortText(m.text) }], permalink });
  }

  // 2. Root mới cần theo dõi: message chủ vừa viết (để bắt reply không @-mention chủ).
  const ownMatches = await searchOwnerMessages(MENTIONS_LOOKBACK_DAYS);
  let maxOwnTs = s.lastOwnMsgTs;
  for (const m of ownMatches) {
    if (parseFloat(m.ts) > parseFloat(maxOwnTs)) maxOwnTs = m.ts;
    if (parseFloat(m.ts) <= parseFloat(s.lastOwnMsgTs)) continue;
    if (!isRecentTs(m.ts)) continue;
    if (m.channelId === DIGEST_CHANNEL) continue; // chủ nói chuyện với bot ở đây, không cần theo dõi reply
    const key = `${m.channelId}:${m.ts}`;
    if (byKey.has(key)) continue;
    byKey.set(key, {
      channel: m.channelId,
      channelName: m.channelName,
      rootTs: m.ts,
      rootText: m.text,
      kind: "reply",
      lastCheckedTs: m.ts,
      lastActivityMs: NOW,
    });
  }

  // 3. Quét từng thread đang theo dõi: reply mới của người khác + phát hiện chủ đã vào chốt sổ.
  const live: WatchedThread[] = [];
  for (const t of byKey.values()) {
    if (firstRun) {
      live.push(t);
      continue;
    }
    const upd = await threadUpdate(t.channel, t.rootTs, t.lastCheckedTs);
    if (!upd) {
      live.push(t);
      continue;
    }
    let watermark = t.lastCheckedTs;
    let others = upd.others;
    if (upd.ownerLatestTs) {
      // Anh đã trả lời trong thread → mọi thứ báo trước đó coi như đã xử lý; câu anh vừa nói trở
      // thành dòng chủ mới, chỉ gom tiếp phần sau nó.
      watermark = upd.ownerLatestTs;
      t.rootText = upd.ownerLatestText || t.rootText;
      t.kind = "reply";
      t.lastActivityMs = NOW;
      others = others.filter((o) => parseFloat(o.ts) > parseFloat(upd.ownerLatestTs as string));
    }
    const fresh: { who: string; text: string }[] = [];
    let firstFreshTs = "";
    for (const o of others) {
      if (parseFloat(o.ts) > parseFloat(watermark)) watermark = o.ts;
      const who = await userName(o.user);
      if (isChannelWide(o.text)) {
        bufferNew.push({
          channel: t.channel,
          channelName: t.channelName,
          ts: o.ts,
          user: o.user,
          userName: who,
          text: o.text,
          permalink: await getPermalink(t.channel, o.ts),
          kind: "reply",
        });
        continue;
      }
      if (!firstFreshTs) firstFreshTs = o.ts;
      fresh.push({ who, text: shortText(o.text) });
    }
    t.lastCheckedTs = watermark;
    if (fresh.length) {
      t.lastActivityMs = NOW;
      const already = pending.find((p) => p.thread === t);
      if (already) already.replies.push(...fresh);
      else pending.push({ thread: t, replies: fresh, permalink: await getPermalink(t.channel, firstFreshTs) });
    }
    live.push(t);
  }

  // 4. Tóm tắt dòng chủ (1 lượt Haiku cho cả batch) rồi render digest đánh số.
  const numbered = pending.map((p, i) => ({ ...p, n: i + 1 }));
  const toSummarize = numbered
    .filter((p) => p.thread.kind === "reply" && p.thread.rootText)
    .map((p) => ({ n: p.n, text: p.thread.rootText }));
  const ownerLines = await summarizeOwnerLines(toSummarize);
  const groups: RenderGroup[] = numbered.map((p) => ({
    n: p.n,
    ownerLine: p.thread.kind === "reply" ? (ownerLines[p.n] ?? shortText(p.thread.rootText, 90)) : null,
    channelName: p.thread.channelName,
    replies: p.replies,
    permalink: p.permalink,
  }));

  if (groups.length) {
    const ts = await postToOwner(renderDigest(groups));
    s.lastDigest = {
      ts,
      items: numbered.map((p) => ({
        n: p.n,
        channel: p.thread.channel,
        threadTs: p.thread.rootTs,
        label: shortText(p.replies[0]?.text ?? p.thread.rootText, 60),
      })),
    };
  }

  s.seeded = true;
  s.lastMentionTs = maxMentionTs;
  s.lastOwnMsgTs = maxOwnTs;
  s.threads = live;
  s.channelWideBuffer = [...s.channelWideBuffer, ...bufferNew];
  saveMentions(s);
  log(
    `mentions xong — ${groups.length} item báo ngay, ${bufferNew.length} channel-wide gom vào digest, ${live.length} thread đang theo dõi`
  );
}

// ==================== INBOX: lệnh chủ trả lời trong digest (mỗi 5') ====================
// "ok all" → ừ hộ vào MỌI thread trong digest gần nhất. Bullet theo số → nhắn đúng nội dung đó vào
// đúng thread. "đọc hết rồi" → chỉ chốt sổ, không nhắn gì. Mọi tin nhắn ra ngoài ở đây đi bằng
// tài khoản bot và CHỈ khi lệnh do chính chủ gõ — ownerCommands đã lọc user === OWNER_UID.
async function inbox() {
  const s = loadMentions();
  const cmds = await ownerCommands(s.lastInboxTs, s.lastDigest?.ts ?? null);
  if (!cmds.length) {
    log("inbox — không có lệnh mới");
    return;
  }
  let maxTs = s.lastInboxTs;
  for (const c of cmds) {
    if (parseFloat(c.ts) > parseFloat(maxTs)) maxTs = c.ts;
    const items = s.lastDigest?.items ?? [];
    if (!items.length) {
      log(`inbox — bỏ qua (chưa có digest để áp): ${c.text.slice(0, 50)}`);
      continue;
    }
    let cmd = parseOwnerCommand(c.text, items.length);
    if (cmd.kind === "unknown") cmd = await classifyCommand(c.text, items.length);
    if (cmd.kind === "read_all") {
      log(`inbox — anh đã đọc hết, chốt sổ ${items.length} item`);
      s.lastDigest = null;
      continue;
    }
    const targets =
      cmd.kind === "ok_all"
        ? items.map((it) => ({ it, text: ackPhrase(`${it.channel}:${it.threadTs}`) }))
        : (cmd.items ?? [])
            .map((x) => {
              const it = items.find((i) => i.n === x.n);
              return it ? { it, text: x.text } : null;
            })
            .filter((x): x is { it: DigestItem; text: string } => !!x);

    const done: string[] = [];
    const failed: string[] = [];
    for (const t of targets) {
      const r = await postThread(t.it.channel, t.it.threadTs, t.text);
      if (r.ok) done.push(`*${t.it.n}.* "${t.text}" → ${t.it.label}`);
      else failed.push(`*${t.it.n}.* ${t.it.label} — lỗi \`${r.error}\``);
      log(`inbox → ${t.it.n}: ${r.ok ? "sent" : r.error}`);
    }
    if (done.length) await postToOwner(`✍️ *Đã trả lời hộ ${addressOwner}* (${done.length})\n` + done.map((d) => `• ${d}`).join("\n"));
    if (failed.length) await postToOwner(`⚠️ *Không gửi được* (${failed.length})\n` + failed.map((d) => `• ${d}`).join("\n"));
    s.lastDigest = null; // 1 digest áp 1 lần, tránh lệnh sau quét lại thread cũ
  }
  s.lastInboxTs = maxTs;
  saveMentions(s);
}

// ==================== NUDGE: nhắc hộ sau 24h im lặng (giờ hành chính) ====================
// Chủ giao việc KÈM HẠN cho ai đó (channel hoặc DM) mà 24h sau người đó chưa hồi âm → bot nhắn
// nhắc nhẹ bằng tài khoản bot, mỗi việc ĐÚNG 1 LẦN, rồi tổng hợp lại báo chủ ở digest.
// 7 ngày đầu (tới NUDGE_LIVE_FROM_MS) chỉ soạn nháp cho chủ soi, KHÔNG gửi ra ngoài.
async function nudge() {
  const a = loadAssign();
  const firstRun = !a.seeded;

  // 1. Chấm message mới của chủ: có phải giao việc có hạn không (Haiku).
  const own = await searchOwnerMessages(MENTIONS_LOOKBACK_DAYS);
  let maxTs = a.lastCheckedTs;
  const fresh = own.filter((m) => {
    if (parseFloat(m.ts) > parseFloat(maxTs)) maxTs = m.ts;
    if (parseFloat(m.ts) <= parseFloat(a.lastCheckedTs)) return false;
    if (!isRecentTs(m.ts)) return false;
    if (m.channelId === DIGEST_CHANNEL || firstRun) return false;
    return !a.items[`${m.channelId}:${m.ts}`];
  });
  const detected = await detectAssignments(
    fresh.map((m, i) => ({ n: i, text: m.text })),
    todayStr()
  );
  log(`nudge — chấm ${fresh.length} tin Sam vừa viết, ${Object.keys(detected).length} là giao việc`);
  for (const [k, d] of Object.entries(detected)) {
    const m = fresh[Number(k)];
    if (!m || !d.content) continue;
    const id = `${m.channelId}:${m.ts}`;
    a.items[id] = {
      id,
      channel: m.channelId,
      channelName: m.channelName,
      ts: m.ts,
      permalink: m.permalink || (await getPermalink(m.channelId, m.ts)),
      content: d.content,
      assignees: d.assignees,
      deadline: d.deadline,
      createdMs: Math.round(parseFloat(m.ts) * 1000),
      status: "open",
    };
    log(`assignment mới: ${d.content} → ${d.assignees.join(", ") || "(chưa rõ ai)"}`);
  }
  a.lastCheckedTs = maxTs;
  a.seeded = true;

  // 2. Việc nào im quá 24h thì nhắc (chỉ trong giờ hành chính — ngoài giờ thì để nhịp sau).
  const live = nudgeIsLive(NOW);
  const sent: string[] = [];
  const drafts: string[] = [];
  for (const it of openAssignments(a)) {
    if (!isRecentTs(it.ts)) continue;
    const replied =
      it.channel.startsWith("D")
        ? await anyOtherMessageAfter(it.channel, it.ts) // DM: người ta trả lời bằng message mới
        : ((await threadUpdate(it.channel, it.ts, it.ts))?.others.length ?? 0) > 0;
    if (replied) {
      it.status = "replied";
      continue;
    }
    if (NOW - it.createdMs < NUDGE_AFTER_MS) continue;
    if (!inBusinessHours(NOW)) continue;

    // DM: assignee chính là người đối diện — channelName của DM là user id, đổi ra tên thật.
    const who =
      pickAssignee(it.assignees) ||
      (it.channel.startsWith("D") && /^U/.test(it.channelName) ? await userName(it.channelName) : "");
    const text = await draftNudge(it.content, who, it.deadline);
    it.draft = text;
    it.status = "nudged";
    it.nudgedAt = new Date().toISOString();
    const line = `• ${it.content} — ${it.assignees.join(", ") || "(chưa rõ ai)"} — "${text}" <${it.permalink}|🔗 thread>`;
    if (live && canPostIn(it.channel)) {
      const r = await postThread(it.channel, it.ts, text);
      if (r.ok) sent.push(line);
      else {
        it.status = "open"; // gửi hỏng thì để nhịp sau thử lại
        it.nudgedAt = undefined;
        log(`nudge FAIL ${it.id}: ${r.error}`);
      }
    } else {
      it.dryRun = true;
      drafts.push(line);
    }
  }

  saveAssign(a);
  if (sent.length) await postToOwner(`🔔 *Nhắc thay ${addressOwner} hôm nay* (${sent.length})\n` + sent.join("\n"));
  if (drafts.length)
    await postToOwner(
      `🔔 *Việc im quá 24h — nháp nhắc, ${selfRef} CHƯA gửi* (${drafts.length})\n` +
        drafts.join("\n") +
        `\n_${selfRef} chấm đúng thì để nguyên, sai thì ${addressOwner} bảo ${selfRef} chỉnh cách nhận diện._`
    );
  log(`nudge xong — ${sent.length} đã gửi, ${drafts.length} nháp, ${openAssignments(a).length} việc còn theo dõi`);
}

/** Gom broadcast <!channel> (mention hoặc reply) tích luỹ trong ngày → 1 tin duy nhất, rồi xoá buffer. */
async function flushChannelWideDigest() {
  const ms = loadMentions();
  if (!ms.channelWideBuffer.length) return;
  const lines = [...ms.channelWideBuffer]
    .sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts))
    .map(
      (it) =>
        `• _${it.kind}_ ${shortText(it.text)} — ${it.userName} — #${it.channelName} — <${it.permalink}|🔗 xem>`
    );
  await postToOwner(`📢 *Channel-wide hôm qua* (${lines.length})\n` + lines.join("\n"));
  ms.channelWideBuffer = [];
  saveMentions(ms);
}

// ==================== DIGEST (08:45) ====================
async function digest() {
  const s = load();
  if (await ensureSeeded(s)) return;
  drainInboxInto(s);
  await scan(s);
  await flushChannelWideDigest();
  const open = openTasks(s).sort((a, b) => a.deadlineMs - b.deadlineMs);
  if (!open.length) {
    await postToOwner(`🗒️ *Follow-up @${botName}* — sáng nay không có việc nào đang chờ. 🎉`);
    save(s);
    return;
  }
  const overdue = open.filter((t) => !t.needsDeadline && t.deadlineMs < NOW);
  const soon = open.filter((t) => !t.needsDeadline && t.deadlineMs >= NOW && t.deadlineMs - NOW <= 48 * 3600000);
  const later = open.filter((t) => !t.needsDeadline && t.deadlineMs - NOW > 48 * 3600000);
  const waiting = open.filter((t) => t.needsDeadline);

  const fmt = (t: Task) =>
    `• ${t.content} — ${assigneeStr(t)} — _${t.deadlineLabel}_ (${humanLeft(t.deadlineMs)}) <${deepLink(t)}|🔗 xem>`;
  const fmtW = (t: Task) => `• ${t.content} — ${assigneeStr(t)} — _chờ ${addressOwner} cho hạn_ <${deepLink(t)}|🔗 xem>`;

  let body = `🗒️ *Digest follow-up @${botName}* — ${new Date().toLocaleDateString("vi-VN")}\n`;
  if (overdue.length) body += `\n*🚨 Quá hạn (${overdue.length})*\n` + overdue.map(fmt).join("\n") + "\n";
  if (soon.length) body += `\n*⏰ Sắp tới hạn ≤48h (${soon.length})*\n` + soon.map(fmt).join("\n") + "\n";
  if (later.length) body += `\n*📌 Đang chờ (${later.length})*\n` + later.map(fmt).join("\n") + "\n";
  if (waiting.length) body += `\n*❓ Chờ deadline (${waiting.length})*\n` + waiting.map(fmtW).join("\n") + "\n";

  await postToOwner(body.trim());
  save(s);
  log(`digest xong — ${open.length} task`);
}

// ==================== CHECKLIST (18:00) ====================
async function checklist() {
  const s = load();
  if (await ensureSeeded(s)) return;
  drainInboxInto(s);
  await scan(s);
  const open = openTasks(s).sort((a, b) => a.deadlineMs - b.deadlineMs);
  if (!open.length) {
    await postToOwner(`✅ *Chốt ngày* — không còn follow-up @${botName} nào đang mở.`);
    save(s);
    return;
  }
  const lines = open.map((t) => {
    const flag = t.needsDeadline ? "❓" : t.deadlineMs < NOW ? "🚨" : t.deadlineMs - NOW <= 48 * 3600000 ? "⏰" : "▫️";
    const dl = t.needsDeadline ? "chờ hạn" : t.deadlineLabel;
    return `- [ ] ${flag} ${t.content} — ${assigneeStr(t)} — ${dl} <${deepLink(t)}|🔗 xem thread>`;
  });
  await postToOwner(`✅ *Checklist follow-up cuối ngày* (${open.length})\n` + lines.join("\n"));
  save(s);
  log(`checklist xong — ${open.length} task`);
}

// ==================== SCAN-ONLY (dry) ====================
async function scanOnly() {
  const s = load();
  await scan(s, true);
  log("dry-run xong (không execute/ack/save).");
}

// ==================== SEED (backfill lúc deploy) ====================
// Đánh dấu MỌI mention hiện có là đã xử lý (KHÔNG route/execute/ack) để bot
// chỉ hành động với mention MỚI kể từ thời điểm deploy.
async function seedInto(s: Store): Promise<number> {
  const matches = await searchBotMentions();
  let n = 0;
  for (const m of matches) {
    if (m.user !== OWNER_UID) continue;
    const id = `${m.channelId}:${m.ts}`;
    if (s.tasks[id]) continue;
    const createdMs = Math.round(parseFloat(m.ts) * 1000);
    s.tasks[id] = baseRecord(id, m.channelId, m.ts, createdMs, "IGNORE", m.permalink ?? "", "backfill");
    n++;
  }
  s.seeded = true;
  return n;
}

async function seed() {
  const s = load();
  const n = await seedInto(s);
  save(s);
  log(`seed xong — backfill ${n} mention (bot chỉ xử lý mention mới từ giờ).`);
}

/** First-run guard: chưa seeded thì seed rồi return true (caller nên dừng, không hành động). */
async function ensureSeeded(s: Store): Promise<boolean> {
  if (s.seeded) return false;
  const n = await seedInto(s);
  save(s);
  log(`first-run seed — backfill ${n} mention, bỏ qua hành động lượt này.`);
  return true;
}

// ==================== MAIN ====================
if (["heartbeat", "mentions", "inbox"].includes(cmd) && !inBusinessHours(Date.now())) {
  log(`${cmd} — ngoài giờ làm việc, bỏ qua.`);
  process.exit(0);
}
try {
  if (cmd === "heartbeat") await heartbeat();
  else if (cmd === "digest") await digest();
  else if (cmd === "checklist") await checklist();
  else if (cmd === "mentions") await mentionsScan();
  else if (cmd === "inbox") await inbox();
  else if (cmd === "nudge") await nudge();
  else if (cmd === "scan") await scanOnly();
  else if (cmd === "seed") await seed();
  else {
    console.error(`Unknown command: ${cmd} (heartbeat|digest|checklist|mentions|inbox|nudge|scan|seed)`);
    process.exit(1);
  }
} catch (e) {
  log(`ERROR: ${(e as Error).message}`);
  process.exit(1);
}
