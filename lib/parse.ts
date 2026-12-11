// Helper thuần (không I/O, dễ test): deadline math + mốc nhắc.
// Việc HIỂU nội dung mention do LLM (lib/route.ts) lo, không dùng regex nữa.

import { loadConfig } from "./config.ts";

export const BOT_UID = loadConfig().bot.slackUserId;

const pad = (n: number) => String(n).padStart(2, "0");

/** "YYYY-MM-DD HH:MM" (LLM trả về) → epoch ms (giờ local ICT). Thiếu giờ → 18:00. */
export function deadlineToMs(s: string | null | undefined): number | null {
  if (!s) return null;
  const m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const d = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    m[4] ? Number(m[4]) : 18,
    m[5] ? Number(m[5]) : 0,
    0,
    0
  );
  const ms = d.getTime();
  return Number.isNaN(ms) ? null : ms;
}

/** Nhãn hiển thị "dd/mm/YYYY HH:MM" từ epoch ms. */
export function deadlineLabel(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`;
}

/** +2 ngày LÀM VIỆC (bỏ T7/CN) tính từ fromMs, chốt 18:00. */
export function plus2WorkingDays(fromMs: number): number {
  const d = new Date(fromMs);
  let added = 0;
  while (added < 2) {
    d.setDate(d.getDate() + 1);
    const wd = d.getDay(); // 0=CN, 6=T7
    if (wd !== 0 && wd !== 6) added++;
  }
  d.setHours(18, 0, 0, 0);
  return d.getTime();
}

export interface Thresholds {
  t80: number;
  t100: number;
  t120: number;
}

/** Mốc nhắc theo % khoảng thời gian tạo→deadline. */
export function thresholds(createdMs: number, deadlineMs: number): Thresholds {
  const dur = deadlineMs - createdMs;
  if (dur <= 0) {
    return { t80: deadlineMs, t100: deadlineMs, t120: deadlineMs };
  }
  return {
    t80: createdMs + 0.8 * dur,
    t100: deadlineMs,
    t120: deadlineMs + 0.2 * dur,
  };
}

/** Trích JSON object đầu tiên trong output của LLM (chịu được rào ```json và text thừa). */
export function extractJson(s: string): any | null {
  const start = s.indexOf("{");
  if (start < 0) return null;
  for (let end = s.lastIndexOf("}"); end > start; end = s.lastIndexOf("}", end - 1)) {
    try {
      return JSON.parse(s.slice(start, end + 1));
    } catch {
      /* thử ngoặc } gần hơn */
    }
  }
  return null;
}

// ---- Giờ hành chính từ config.schedule ----
// Timezone do daemon thiết lập.

const schedule = loadConfig().schedule;

function timeToMinutes(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

export const BH_START_MIN = timeToMinutes(schedule.businessStart);
export const BH_END_MIN = timeToMinutes(schedule.businessEnd);

/** true nếu thời điểm ms rơi trong giờ hành chính — dùng để KHÔNG nhắn nhắc lúc 2h sáng. */
export function inBusinessHours(ms: number): boolean {
  const d = new Date(ms);
  const wd = d.getDay(); // 0=CN, 6=T7
  if (!schedule.businessDays.includes(wd)) return false;
  const mins = d.getHours() * 60 + d.getMinutes();
  return mins >= BH_START_MIN && mins <= BH_END_MIN;
}

/** Mốc im lặng từ config.schedule trước khi nhắc, tính theo GIỜ ĐỒNG HỒ kể từ lúc được giao.
 *  Đến hạn mà ngoài giờ hành chính thì `inBusinessHours` giữ lại, nhịp chạy đầu giờ sau sẽ gửi. */
export const NUDGE_AFTER_MS = schedule.nudgeAfterHours * 3600_000;
