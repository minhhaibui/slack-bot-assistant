import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { heartbeatPath, readHeartbeat, touchHeartbeat } from "./heartbeat.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

test("touchHeartbeat ghi và readHeartbeat đọc lại đúng dữ liệu", () => {
  const directory = mkdtempSync("/tmp/signals-heartbeat-");
  directories.push(directory);
  const path = join(directory, "heartbeat.json");
  touchHeartbeat(123_456, path);
  const heartbeat = readHeartbeat(path);
  expect(heartbeat).toMatchObject({ at: 123_456, pid: process.pid });
  expect(typeof heartbeat?.host).toBe("string");
  expect(heartbeatPath(join(directory, "signals-state.json"))).toBe(path);
});

test("file heartbeat hỏng trả null thay vì throw", () => {
  const directory = mkdtempSync("/tmp/signals-heartbeat-");
  directories.push(directory);
  const path = join(directory, "heartbeat.json");
  writeFileSync(path, "{");
  expect(readHeartbeat(path)).toBeNull();
});
