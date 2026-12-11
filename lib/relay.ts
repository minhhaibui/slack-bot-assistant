// Nhận event Slack từ relay SSE của Avada (slack-events.avada.net) thay cho Socket Mode.
// Chỉ mở 1 kết nối ra ngoài; rớt thì nối lại kèm Last-Event-ID để server gửi bù tin lỡ.
// Server ping 20s/lần → quá IDLE_MS không nhận byte nào coi như kết nối chết, nối lại.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const RELAY_URL = process.env.SLACK_RELAY_URL || "https://slack-events.avada.net/relay/stream";
const IDLE_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;

export interface RelayOptions {
  token: string;
  lastIdFile: string; // lưu id event cuối đã nhận để restart vẫn resume được
  onEvent: (data: any) => void;
  log: (msg: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function startRelay(opts: RelayOptions): { close(): void } {
  let stopped = false;
  let ctrl: AbortController | null = null;
  let lastId = existsSync(opts.lastIdFile) ? readFileSync(opts.lastIdFile, "utf-8").trim() : "";

  const handleBlock = (block: string) => {
    let id = "";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue; // comment / ping
      const i = line.indexOf(":");
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
      if (field === "id") id = value;
      else if (field === "data") data.push(value);
    }
    if (data.length) {
      try {
        opts.onEvent(JSON.parse(data.join("\n")));
      } catch (e: any) {
        opts.log(`relay: bỏ event không parse được (${e?.message || e})`);
      }
    }
    if (id) {
      lastId = id;
      try {
        writeFileSync(opts.lastIdFile, id);
      } catch {}
    }
  };

  (async () => {
    let backoff = 1000;
    while (!stopped) {
      ctrl = new AbortController();
      let idle: ReturnType<typeof setTimeout> | undefined;
      const kick = () => {
        clearTimeout(idle);
        idle = setTimeout(() => ctrl?.abort(), IDLE_MS);
      };
      try {
        const headers: Record<string, string> = { "x-token": opts.token, accept: "text/event-stream" };
        if (lastId) headers["Last-Event-ID"] = lastId;
        kick();
        const res = await fetch(RELAY_URL, { headers, signal: ctrl.signal });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        opts.log(`relay connected${lastId ? ` (resume sau id ${lastId})` : ""}`);
        backoff = 1000;
        const decoder = new TextDecoder();
        let buf = "";
        for await (const chunk of res.body as any) {
          kick();
          buf += decoder.decode(chunk, { stream: true }).replace(/\r/g, "");
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            handleBlock(buf.slice(0, i));
            buf = buf.slice(i + 2);
          }
        }
        throw new Error("stream đóng");
      } catch (e: any) {
        if (stopped) break;
        const msg = e?.name === "AbortError" ? `không nhận gì ${IDLE_MS / 1000}s` : e?.message || e;
        opts.log(`relay rớt: ${msg} — nối lại sau ${backoff / 1000}s`);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      } finally {
        clearTimeout(idle);
      }
    }
  })();

  return {
    close() {
      stopped = true;
      ctrl?.abort();
    },
  };
}
