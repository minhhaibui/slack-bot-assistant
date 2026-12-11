import { test, expect } from "bun:test";
import { deadlineToMs, deadlineLabel, plus2WorkingDays, thresholds, extractJson, inBusinessHours } from "./parse.ts";

test("deadlineToMs: có giờ", () => {
  const ms = deadlineToMs("2026-07-30 09:30")!;
  const d = new Date(ms);
  expect(d.getFullYear()).toBe(2026);
  expect(d.getMonth()).toBe(6);
  expect(d.getDate()).toBe(30);
  expect(d.getHours()).toBe(9);
  expect(d.getMinutes()).toBe(30);
});

test("deadlineToMs: thiếu giờ → 18:00", () => {
  const d = new Date(deadlineToMs("2026-08-03")!);
  expect(d.getHours()).toBe(18);
  expect(d.getMinutes()).toBe(0);
});

test("deadlineToMs: null/rác → null", () => {
  expect(deadlineToMs(null)).toBeNull();
  expect(deadlineToMs("không rõ")).toBeNull();
});

test("deadlineLabel format dd/mm/YYYY HH:MM", () => {
  expect(deadlineLabel(deadlineToMs("2026-08-03 18:00")!)).toBe("03/08/2026 18:00");
});

test("plus2WorkingDays: thứ 6 → thứ 3 (nhảy qua cuối tuần)", () => {
  const fri = new Date(2026, 6, 24, 10, 0).getTime(); // 24/07/2026 là thứ 6
  const d = new Date(plus2WorkingDays(fri));
  expect(d.getDay()).toBe(2); // thứ 3
  expect(d.getDate()).toBe(28);
  expect(d.getHours()).toBe(18);
});

test("plus2WorkingDays: thứ 2 → thứ 4", () => {
  const mon = new Date(2026, 6, 20, 10, 0).getTime(); // 20/07/2026 thứ 2
  const d = new Date(plus2WorkingDays(mon));
  expect(d.getDay()).toBe(3); // thứ 4
  expect(d.getDate()).toBe(22);
});

test("thresholds 80/100/120", () => {
  const c = 1_000_000_000_000;
  const dl = c + 10 * 86400000;
  const th = thresholds(c, dl);
  expect(th.t80).toBe(c + 8 * 86400000);
  expect(th.t100).toBe(dl);
  expect(th.t120).toBe(dl + 2 * 86400000);
});

test("thresholds: deadline <= tạo → quá hạn ngay", () => {
  const th = thresholds(1000, 500);
  expect(th.t80).toBe(th.t120);
});

test("extractJson: bỏ rào ```json và text thừa", () => {
  const s = 'Đây nhé:\n```json\n{"lane":"QUESTION","content":"x"}\n```\nhết.';
  expect(extractJson(s)).toEqual({ lane: "QUESTION", content: "x" });
});

test("extractJson: không có JSON → null", () => {
  expect(extractJson("không có gì")).toBeNull();
});

test("inBusinessHours: T2–T6 08:30–17:30, ngoài khung thì false", () => {
  const at = (y: number, m: number, d: number, h: number, mi: number) => new Date(y, m - 1, d, h, mi).getTime();
  expect(inBusinessHours(at(2026, 9, 14, 9, 0))).toBe(true); // T2 09:00
  expect(inBusinessHours(at(2026, 9, 14, 8, 29))).toBe(false); // T2 08:29 — sớm quá
  expect(inBusinessHours(at(2026, 9, 14, 17, 31))).toBe(false); // T2 17:31 — muộn quá
  expect(inBusinessHours(at(2026, 9, 18, 17, 30))).toBe(true); // T6 17:30 — mốc cuối vẫn tính
  expect(inBusinessHours(at(2026, 9, 19, 10, 0))).toBe(false); // T7
  expect(inBusinessHours(at(2026, 9, 20, 10, 0))).toBe(false); // CN
});
