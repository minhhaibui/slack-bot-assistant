#!/usr/bin/env node
// Bot real-time daemon (Stage 2) — Socket Mode.
// CHẠY BẰNG NODE, không Bun: Bun resolve `ws` về shim nội bộ, `.ping()` của nó vỡ
// (undici.ping undefined) → socket rớt + reconnect mỗi ~7s. Node dùng ws@8 thật, ổn định.
// - app_mention ở channel: Haiku phân luồng → xử lý NGAY, reply trong thread gốc AS ELON (xoxb).
// - message trong DM chủ: trợ lý hội thoại (Opus), trả lời AS BOT.
// CHỈ chủ workspace. Reaction trạng thái để BOT (khác chủ → không tự-đóng-task).
// Nhận event VÀ post đều cần bot là member channel (auto-join public; private phải invite tay).

import { SocketModeClient } from "@slack/socket-mode";
import { appendFileSync } from "fs";
import { assertConfigured, loadConfig } from "./lib/config.ts";
import { persona } from "./lib/persona.ts";
import { getSecrets, requireSecret } from "./lib/secrets.ts";
import { startRelay } from "./lib/relay.ts";
import { routeMention, executeMention, EXEC_TIMEOUT_MIN } from "./lib/route.ts";
import { buildFollowup, baseRecord } from "./lib/task.ts";
import { appendInbox, knownIds, findOpenTasksInThread, CLOSE_MARKER } from "./lib/store.ts";
import {
  postThread,
  postThreadAnyChannel,
  postToOwner,
  botPost,
  botReact,
  botUnreact,
  botJoin,
  threadContext,
  getPermalink,
  isDoneReply,
  userName,
  OWNER_UID,
  OWNER_DM,
  DIGEST_CHANNEL,
  type SearchMatch,
} from "./lib/slack.ts";

const config = loadConfig();
assertConfigured(config);
const { ownerName, botName, addressOwner, selfRef } = persona();
// Có SLACK_RELAY_TOKEN → nhận event qua relay SSE (resume được tin lỡ); không thì Socket Mode.
const RELAY_TOKEN = getSecrets().SLACK_RELAY_TOKEN;
const APP_TOKEN = RELAY_TOKEN ? "" : requireSecret("SLACK_APP_TOKEN");
const LOG = config.paths.logFile;
const processed = knownIds();

function log(msg: string) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
  try {
    appendFileSync(LOG, line);
  } catch {}
}
process.on("unhandledRejection", (r: any) => log(`unhandledRejection: ${r?.message || r}`));
process.on("uncaughtException", (e: any) => log(`uncaughtException: ${e?.message || e}`));

/** Reply trong thread AS ELON (xoxb); bot không ở trong channel → fallback báo #sam-daily-digest. */
async function reply(channel: string, ts: string, text: string, permalink: string) {
  const r = await postThread(channel, ts, text);
  if (!r.ok) {
    log(`postThread fail (${r.error}) → báo #sam-daily-digest`);
    await postToOwner(`${text}\n<${permalink}|↗ nguồn>`);
  }
}

async function handleMention(event: any) {
  if (event.user !== OWNER_UID) return; // chỉ chủ
  const channel: string = event.channel;
  const ts: string = event.ts;
  const text: string = event.text ?? "";
  const id = `${channel}:${ts}`;
  if (processed.has(id)) return;
  processed.add(id);

  log(`mention ${channel} ${ts}: ${text.slice(0, 80)}`);
  await botJoin(channel); // để bot nhận event lần sau + được react
  await botReact(channel, ts, "eyes");

  // Reply "done" kèm mention bot trong thread → đóng task NGAY, không chờ poll 30'.
  // Ghi close-marker vào inbox; heartbeat áp vào tasks.json (chỉ heartbeat được ghi file đó).
  const threadTs: string = event.thread_ts ?? "";
  if (threadTs && threadTs !== ts && isDoneReply(text)) {
    // Đóng MỌI task mở trong thread — kể cả task sinh từ 1 reply trước đó (ts ≠ threadTs),
    // không chỉ task gắn với message gốc. Thiếu vế này thì "stop fu" đẻ task rồi "done" không đóng nổi.
    const parents = findOpenTasksInThread(channel, threadTs);
    if (parents.length) {
      const doneAt = new Date().toISOString();
      for (const p of parents) appendInbox({ ...p, status: "done", doneReason: CLOSE_MARKER, doneAt });
      await botUnreact(channel, ts, "eyes");
      await botReact(channel, ts, "white_check_mark"); // ✅ trên chính câu "done"
      // Gỡ MỌI reaction trạng thái đang mở trên message gốc (📌 có deadline / ❓ đang chờ hạn),
      // không thì message vừa ☑️ đã đóng lại vừa ❓ như còn chờ.
      for (const p of parents) {
        for (const r of ["pushpin", "question", "eyes"]) await botUnreact(channel, p.ts, r);
      }
      for (const r of ["pushpin", "question", "eyes"]) await botUnreact(channel, threadTs, r);
      await botReact(channel, threadTs, "ballot_box_with_check"); // ☑️ task đã đóng
      log(`  → CLOSE ${parents.length} task trong thread ${channel}:${threadTs}`);
      return;
    }
    log(`  done-reply nhưng không thấy task mở ${channel}:${threadTs} → xử lý như mention thường`);
  }

  const ctx = await threadContext(channel, event.thread_ts ?? "", ts);
  const permalink = await getPermalink(channel, ts);
  const createdMs = Math.round(parseFloat(ts) * 1000);
  const route = await routeMention(text, ctx);
  // 👀 giữ nguyên tới tận nhánh kết thúc — mỗi nhánh tự gỡ rồi đóng bằng reaction riêng,
  // nhờ vậy KHÔNG có khoảng trống "không reaction nào" trông như bot chết.

  if (!route) {
    await botUnreact(channel, ts, "eyes");
    await reply(channel, ts, `⚠️ ${botName} chưa rõ ý ${addressOwner} — ${addressOwner} nói cụ thể hơn giúp ${selfRef} nhé.`, permalink);
    appendInbox(baseRecord(id, channel, ts, createdMs, "IGNORE", permalink, "route-error"));
    await botReact(channel, ts, "question");
    return;
  }
  log(`  → ${route.lane}`);

  // IGNORE vẫn phải để lại dấu: trước đây im hoàn toàn nên không phân biệt được với bot chết.
  if (route.lane === "IGNORE") {
    await botUnreact(channel, ts, "eyes");
    await botReact(channel, ts, "see_no_evil"); // 🙈 = em đọc rồi, không có việc gì để làm
    appendInbox(baseRecord(id, channel, ts, createdMs, "IGNORE", permalink, "ignored"));
    return;
  }

  if (route.lane === "ACTION_NOW" || route.lane === "QUESTION") {
    const tier = route.model_override === "opus" ? "opus" : "sonnet";
    const result = await executeMention(text, ctx, tier);
    await botUnreact(channel, ts, "eyes");
    await reply(channel, ts, result.text, permalink);
    if (result.timedOut) {
      // Reply trong thread có thể ở channel chủ không theo dõi → luôn báo riêng ở digest.
      await postToOwner(`${result.text}\n• <${permalink}|Mở thread>`);
      await botReact(channel, ts, "hourglass"); // ⌛ = chạy quá hạn, chưa có kết quả
      log(`  → TIMEOUT ${tier} sau ${EXEC_TIMEOUT_MIN} phút, đã báo Sam`);
    } else {
      await botReact(channel, ts, "white_check_mark");
    }
    const rec = baseRecord(id, channel, ts, createdMs, route.lane, permalink, "executed");
    rec.content = route.content;
    appendInbox(rec);
    return;
  }

  // FOLLOW_UP / REMIND_ME — trừ digest: kênh bot báo cáo cho chủ, track ở đây là tự
  // nhìn thấy mình (chủ dặn luật kèm mention bot → task không hạn → digest/checklist lôi ra mỗi ngày).
  if (channel === DIGEST_CHANNEL) {
    appendInbox(baseRecord(id, channel, ts, createdMs, "IGNORE", permalink, "no-track-in-sam-channel"));
    await botUnreact(channel, ts, "eyes");
    await botReact(channel, ts, "see_no_evil");
    log(`  bỏ track FOLLOW_UP trong #sam-daily-digest (chống loop)`);
    return;
  }
  const m: SearchMatch = { channelId: channel, channelName: channel, ts, user: OWNER_UID, text, permalink };
  const rec = await buildFollowup(id, m, createdMs, route, permalink, threadTs);
  appendInbox(rec);
  await botUnreact(channel, ts, "eyes");
  if (rec.needsDeadline) {
    await reply(
      channel,
      ts,
      `📌 ${botName} đã ghi nhận. <@${OWNER_UID}> cho xin *deadline* việc này với (reply thread này). Không thì sau 6h dùng mặc định *+2 ngày (${rec.deadlineLabel})*.`,
      permalink
    );
    await botReact(channel, ts, "question");
  } else {
    await reply(
      channel,
      ts,
      `📌 ${botName} đang theo dõi — deadline *${rec.deadlineLabel}*. Xong thì react ✅ hoặc reply "done @${botName}".`,
      permalink
    );
    await botReact(channel, ts, "pushpin");
  }
}

async function handleDM(event: any) {
  // CHỈ DM của chủ. Người khác DM bot → im lặng tuyệt đối.
  if (event.channel !== OWNER_DM || event.user !== OWNER_UID || event.bot_id || event.subtype) return;
  const text: string = event.text ?? "";
  if (!text.trim()) return;
  const id = `${event.channel}:${event.ts}`;
  if (processed.has(id)) return; // relay gửi bù có thể trùng
  processed.add(id);
  log(`DM: ${text.slice(0, 80)}`);
  await botReact(event.channel, event.ts, "eyes");
  const result = await executeMention(text, null, "opus"); // trợ lý hội thoại
  await botUnreact(event.channel, event.ts, "eyes");
  await botPost(event.channel, result.text, event.ts); // trả lời AS ELON trong DM
  // Đây đã là DM của chủ nên chính result.text là lời báo timeout, không cần postToOwner nữa.
  await botReact(event.channel, event.ts, result.timedOut ? "hourglass" : "white_check_mark");
  if (result.timedOut) log(`  → TIMEOUT opus sau ${EXEC_TIMEOUT_MIN} phút (DM)`);
}

/** HaiBM chốt 17/11/2026: người khác tag bot → chỉ đáp 1 câu cố định (thay handleStatusReport), mọi kênh. */
async function handleNonOwner(event: any) {
  const channel: string = event.channel;
  const ts: string = event.ts;
  const id = `${channel}:${ts}`;
  if (processed.has(id)) return;
  processed.add(id);
  const who = await userName(event.user);
  const permalink = await getPermalink(channel, ts);
  const rec = baseRecord(id, channel, ts, Math.round(parseFloat(ts) * 1000), "IGNORE", permalink, "ignored");
  rec.content = `(${who}) ${(event.text ?? "").slice(0, 80)}`;
  if (event.bot_id || /\b(bot|agent)\b|_bot|bot_/i.test(who)) {
    appendInbox({ ...rec, doneReason: "other-bot" });
    return;
  }
  const r = await postThreadAnyChannel(
    channel,
    event.thread_ts ?? ts,
    `<@${event.user}> Em chỉ nhận việc do anh ${ownerName} giao thôi ạ. Anh/chị cần gì thì nhắn trực tiếp anh ${ownerName} giúp em nhé ạ.`
  );
  if (!r.ok) log(`handleNonOwner FAIL ${id}: ${r.error}`);
  appendInbox({ ...rec, doneReason: "declined-non-owner" });
  log(`từ chối mention của ${who} (${event.user}) ${id}`);
}

// HaiBM chốt 17/11/2026: chỉ xử lý tin trong 2 ngày gần nhất — relay resume có thể gửi bù tin cũ.
const isRecentTs = (ts: string): boolean => Date.now() - parseFloat(ts) * 1000 <= 2 * 86400_000;

function dispatch(event: any) {
  if (!event.ts || !isRecentTs(event.ts)) return;
  if (event.type === "app_mention") {
    const p = event.user === OWNER_UID ? handleMention(event) : handleNonOwner(event);
    p.catch((e) => log(`mention err: ${e?.message || e}`));
  } else if (event.type === "message") handleDM(event).catch((e) => log(`dm err: ${e?.message || e}`));
}

async function main() {
  let stopEvents: () => Promise<void>;
  if (RELAY_TOKEN) {
    const relay = startRelay({
      token: RELAY_TOKEN,
      lastIdFile: `${config.paths.dataDir}/relay-last-event-id`,
      onEvent: (data) => {
        const event = data?.event ?? data;
        if (!event?.type) return;
        // Relay gửi tag bot ở channel dạng `message` (channel_type group/channel, targets=[bot]),
        // không phải `app_mention` → đổi lại để đi đúng nhánh mention. Bỏ tin sửa/xoá và tin bot.
        if (event.type === "message" && event.channel_type !== "im") {
          if (event.subtype || event.bot_id) return;
          dispatch({ ...event, type: "app_mention" });
        } else dispatch(event);
      },
      log,
    });
    stopEvents = async () => relay.close();
    log(`${botName}-daemon running qua relay SSE (posts AS ${botName}/xoxb; bỏ qua ${processed.size} id đã biết).`);
  } else {
    const client = new SocketModeClient({ appToken: APP_TOKEN });
    client.on("slack_event", async (args: any) => {
      try {
        if (typeof args?.ack === "function") await args.ack();
      } catch {}
      const event = args?.event ?? args?.body?.event;
      if (event) dispatch(event);
    });
    client.on("connected", () => log("Socket Mode connected"));
    client.on("reconnecting", () => log("reconnecting..."));
    await client.start();
    stopEvents = async () => {
      await client.disconnect().catch(() => {});
    };
    log(`${botName}-daemon running (posts AS ${botName}/xoxb; bỏ qua ${processed.size} id đã biết).`);
  }

  // Signal bus: webhook receiver trên loopback (Grafana/Crisp/GitLab) + heartbeat cho dead-man
  // switch. Ký sinh vào daemon vì đây là process duy nhất chạy liên tục — và chạy Node, thứ mà
  // giới hạn body của server cần (shim node:http của Bun nuốt throw giữa stream).
  // Không có SIGNALS_WEBHOOK_TOKEN thì server vẫn lên nhưng từ chối mọi webhook (fail-closed).
  let signalServer: { close(): void } | null = null;
  if (process.env.SIGNALS_DISABLE !== "1") {
    try {
      const { startSignalServer } = await import("./lib/signals/server.ts");
      const { getConfig } = await import("./lib/signals/config.ts");
      signalServer = startSignalServer(undefined, {
        // Bind hỏng là lỗi async — không báo ra thì bus im lặng không nhận webhook nào.
        onBindFailure: (message) => {
          botPost(getConfig().channel, `🛑 ${message}`).catch((e) => log(`báo lỗi bind thất bại: ${e?.message || e}`));
        },
      });
      log(`signal bus listening on ${process.env.SIGNALS_HOST ?? "127.0.0.1"}:${process.env.SIGNALS_PORT ?? 8787}`);
    } catch (e: any) {
      // Port bận hoặc module lỗi KHÔNG được kéo sập Socket Mode — đó mới là việc chính.
      log(`signal bus không khởi động được: ${e?.message || e}`);
    }
  }

  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, async () => {
      log(`${sig} — shutting down`);
      signalServer?.close();
      await stopEvents();
      process.exit(0);
    });
  }
}

await main();
