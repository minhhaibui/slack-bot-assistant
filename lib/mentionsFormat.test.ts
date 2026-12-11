import { afterAll, beforeAll, test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearConfigCache } from "./config.ts";
import {
  renderDigest,
  parseOwnerCommand,
  ackPhrase,
  ACK_PHRASES,
  shortText,
  pickAssignee,
} from "./mentionsFormat.ts";

const configDir = mkdtempSync("/tmp/elon-mentions-format-");
const previousConfigPath = process.env.BOT_CONFIG_PATH;

beforeAll(() => {
  process.env.BOT_CONFIG_PATH = join(configDir, "bot.jsonc");
  writeFileSync(process.env.BOT_CONFIG_PATH, '{ "owner": { "name": "Linh" } }');
  clearConfigCache();
});

afterAll(() => {
  if (previousConfigPath === undefined) delete process.env.BOT_CONFIG_PATH;
  else process.env.BOT_CONFIG_PATH = previousConfigPath;
  clearConfigCache();
  rmSync(configDir, { recursive: true, force: true });
});

test("renderDigest: 1 người trả lời → 1 dòng, không gạch đầu dòng", () => {
  const out = renderDigest([
    {
      n: 1,
      ownerLine: "chốt giá gói Pro chưa?",
      channelName: "chatty-growth",
      replies: [{ who: "Drake", text: "đang đợi finance" }],
      permalink: "https://x/1",
    },
  ]);
  expect(out).toContain("*1.* Linh: chốt giá gói Pro chưa?");
  expect(out).toContain("Drake: đang đợi finance");
  expect(out).not.toContain("•");
});

test("renderDigest: nhiều người trả lời → gạch đầu dòng", () => {
  const out = renderDigest([
    {
      n: 2,
      ownerLine: "ai handle ticket 123?",
      channelName: "cs",
      replies: [
        { who: "Tùng", text: "em nhận rồi" },
        { who: "Hương", text: "đã escalate" },
      ],
      permalink: "https://x/2",
    },
  ]);
  expect(out).toContain("• Tùng: em nhận rồi");
  expect(out).toContain("• Hương: đã escalate");
});

test("renderDigest: mention lẻ không có dòng Sam", () => {
  const out = renderDigest([
    { n: 1, ownerLine: null, channelName: "ads", replies: [{ who: "Hạnh", text: "duyệt budget" }], permalink: "https://x/3" },
  ]);
  expect(out).toContain("*1.* _#ads_ — mention anh");
  expect(out).not.toContain("Sam:");
});

test("parseOwnerCommand: ok all các biến thể", () => {
  for (const s of ["ok all", "OK ALL", "ok hết", "ok tất cả", "ok all nhé"]) {
    expect(parseOwnerCommand(s, 3).kind).toBe("ok_all");
  }
});

test("parseOwnerCommand: bullet đánh số → map đúng item", () => {
  const c = parseOwnerCommand("1. ok\n2. done\n3. em check lại giúp anh", 3);
  expect(c.kind).toBe("per_item");
  expect(c.items).toEqual([
    { n: 1, text: "ok" },
    { n: 2, text: "done" },
    { n: 3, text: "em check lại giúp anh" },
  ]);
});

test("parseOwnerCommand: bullet không số → đánh số theo thứ tự", () => {
  const c = parseOwnerCommand("- ok\n- done", 2);
  expect(c.items).toEqual([
    { n: 1, text: "ok" },
    { n: 2, text: "done" },
  ]);
});

test("parseOwnerCommand: bullet vượt số item thì bỏ, không nhắn nhầm thread", () => {
  const c = parseOwnerCommand("1. ok\n9. done", 2);
  expect(c.items).toEqual([{ n: 1, text: "ok" }]);
});

test("parseOwnerCommand: ack chung → read_all (KHÔNG nhắn gì ra ngoài)", () => {
  for (const s of ["ok", "đọc hết rồi", "đã đọc", "nắm rồi", "👍"]) {
    expect(parseOwnerCommand(s, 3).kind).toBe("read_all");
  }
});

test("parseOwnerCommand: câu lạ → unknown để Haiku phân xử", () => {
  expect(parseOwnerCommand("cái số 2 em nhắc Tùng giúp anh", 3).kind).toBe("unknown");
});

test("ackPhrase: deterministic + nằm trong danh sách Sam chốt", () => {
  const a = ackPhrase("C123:1.1");
  expect(ackPhrase("C123:1.1")).toBe(a);
  expect(ACK_PHRASES).toContain(a);
  expect(new Set(["C1:1", "C2:2", "C3:3", "C4:4", "C5:5"].map(ackPhrase)).size).toBeGreaterThan(1);
});

test("shortText: cắt và giữ 1 dòng", () => {
  expect(shortText("a\n  b")).toBe("a b");
  expect(shortText("x".repeat(210)).endsWith("…")).toBe(true);
});

test("pickAssignee: bỏ đại từ, giữ tên thật / mã user", () => {
  expect(pickAssignee(["e"])).toBe("");
  expect(pickAssignee(["em", "Tùng"])).toBe("Tùng");
  expect(pickAssignee(["<@U0565JU98BD>"])).toBe("<@U0565JU98BD>");
  expect(pickAssignee([])).toBe("");
});
