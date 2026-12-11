import { test, expect } from "bun:test";
import { pruneThreads, isChannelWide, ROOT_TTL_MS, type WatchedThread } from "./mentionsStore.ts";

const NOW = 1_760_000_000_000;
const thread = (lastActivityMs: number): WatchedThread => ({
  channel: "C1",
  channelName: "x",
  rootTs: "1.1",
  rootText: "hỏi gì đó",
  kind: "reply",
  lastCheckedTs: "1.1",
  lastActivityMs,
});

test("pruneThreads: giữ thread còn hoạt động trong 24h, bỏ thread im lâu", () => {
  const live = thread(NOW - 3600_000);
  const stale = thread(NOW - ROOT_TTL_MS - 1000);
  expect(pruneThreads([live, stale], NOW)).toEqual([live]);
});

test("pruneThreads: Sam reply mới → lastActivity nhảy lên, thread sống tiếp", () => {
  const old = thread(NOW - ROOT_TTL_MS - 1000);
  const refreshed = { ...old, lastActivityMs: NOW };
  expect(pruneThreads([refreshed], NOW)).toHaveLength(1);
});

test("isChannelWide", () => {
  expect(isChannelWide("<!channel> họp 3h")).toBe(true);
  expect(isChannelWide("<@US59J9CRM> anh ơi")).toBe(false);
  expect(isChannelWide("<!here> ping")).toBe(false);
});
