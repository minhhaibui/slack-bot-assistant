// Builder dùng chung cho cả poll (runner.ts) lẫn real-time daemon (daemon.ts).

import { userName, BOT_UID, OWNER_UID, type SearchMatch } from "./slack.ts";
import { deadlineToMs, deadlineLabel, plus2WorkingDays } from "./parse.ts";
import type { Route } from "./route.ts";
import type { Task, Lane } from "./store.ts";

export function baseRecord(
  id: string,
  channel: string,
  ts: string,
  createdMs: number,
  lane: Lane,
  permalink: string,
  done?: string,
  threadTs?: string
): Task {
  return {
    id,
    channel,
    ts,
    threadTs: threadTs && threadTs !== ts ? threadTs : undefined,
    permalink,
    lane,
    content: "",
    assignees: [],
    createdMs,
    deadlineMs: 0,
    deadlineLabel: "",
    deadlineConfidence: "none",
    needsDeadline: false,
    remindersSent: [],
    status: done
      ? ["ignored", "route-error", "backfill", "status-report"].includes(done)
        ? "ignored"
        : "done"
      : "open",
    doneReason: done,
    doneAt: done ? new Date().toISOString() : undefined,
    addedAt: new Date().toISOString(),
  };
}

/** Thay <@id> assignee bằng @Tên, bỏ token bot còn sót. */
export function cleanContent(raw: string, assignees: { id: string; name: string }[]): string {
  let c = raw;
  for (const a of assignees) c = c.replace(new RegExp(`<@${a.id}>`, "g"), `@${a.name}`);
  return c
    .replace(new RegExp(`<@${BOT_UID}>`, "g"), "")
    .replace(/<@U[A-Z0-9]+>/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** Resolve assignee ids trong text (bỏ bot & chủ) → [{id,name}]. REMIND_ME → []. */
export async function resolveAssignees(
  text: string,
  lane: Lane
): Promise<{ id: string; name: string }[]> {
  if (lane === "REMIND_ME") return [];
  const ids = [...new Set(
    [...text.matchAll(/<@(U[A-Z0-9]+)>/g)].map((x) => x[1]).filter((u) => u !== BOT_UID && u !== OWNER_UID)
  )];
  const out: { id: string; name: string }[] = [];
  for (const uid of ids) out.push({ id: uid, name: await userName(uid) });
  return out;
}

/** Dựng record FOLLOW_UP/REMIND_ME hoàn chỉnh (status open). */
export async function buildFollowup(
  id: string,
  m: SearchMatch,
  createdMs: number,
  route: Route,
  permalink: string,
  threadTs?: string
): Promise<Task> {
  const assignees = await resolveAssignees(m.text, route.lane as Lane);
  const dl = deadlineToMs(route.deadline);
  const rec = baseRecord(id, m.channelId, m.ts, createdMs, route.lane as Lane, permalink, undefined, threadTs);
  rec.content = cleanContent(route.content || m.text, assignees);
  rec.assignees = assignees;
  if (dl) {
    rec.deadlineMs = dl;
    rec.needsDeadline = false;
  } else {
    rec.deadlineMs = plus2WorkingDays(createdMs);
    rec.needsDeadline = true;
    rec.deadlineAskedAt = Date.now();
  }
  rec.deadlineLabel = deadlineLabel(rec.deadlineMs);
  rec.deadlineConfidence = route.deadline_confidence;
  if (route.model_override === "opus") rec.modelOverride = "opus";
  if (route.notify_all) rec.notifyAll = true;
  return rec;
}
