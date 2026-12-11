import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { join } from "node:path";
import { startSignalServer } from "./server.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Outcome, Signal } from "./types.ts";

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

let directory = "";
let handler: Handler | undefined;
const NOW = Date.UTC(2026, 7, 13, 3, 0, 0);

beforeEach(() => {
  directory = mkdtempSync("/tmp/signals-server-");
  process.env.SIGNALS_STATE_PATH = join(directory, "signals-state.json");
  process.env.SIGNALS_CONFIG_PATH = join(directory, "signals.jsonc");
  writeFileSync(process.env.SIGNALS_CONFIG_PATH, "{}");
});

afterEach(() => {
  delete process.env.SIGNALS_WEBHOOK_TOKEN;
  delete process.env.SIGNALS_STATE_PATH;
  delete process.env.SIGNALS_CONFIG_PATH;
  rmSync(directory, { recursive: true, force: true });
});

function createServer(emitted: Signal[] = []): void {
  const server = startSignalServer(0, {
    now: () => NOW,
    emit: async (signal): Promise<Outcome> => {
      emitted.push(signal);
      return { action: "emitted", tier: "notify", degraded: false };
    },
    serverFactory: (nextHandler) => {
      handler = nextHandler;
      let port = 0;
      return {
        listen: (nextPort) => {
          // Mô phỏng port ngẫu nhiên mà OS cấp khi caller yêu cầu port 0.
          port = nextPort === 0 ? 31_337 : nextPort;
        },
        close: () => {},
        address: () => ({ port }),
      };
    },
  });
  // Port 0 là lựa chọn của caller; OS sẽ cấp port ngẫu nhiên khi server thật được bind.
  expect(server.port).toBeGreaterThan(0);
}

async function request(method: string, path: string, headers: Record<string, string> = {}, body = ""): Promise<{ status: number; body: unknown }> {
  const raw = Object.assign(Readable.from(body ? [body] : []), { method, url: path, headers }) as IncomingMessage;
  let status = 0;
  let text = "";
  const response = {
    writeHead: (nextStatus: number) => {
      status = nextStatus;
    },
    end: (value?: string) => {
      text = value ?? "";
    },
  } as unknown as ServerResponse;
  await handler!(raw, response);
  return { status, body: JSON.parse(text) };
}

function payload(): string {
  return JSON.stringify({ alerts: [{ status: "firing", labels: { alertname: "HighCPU", severity: "critical" } }] });
}

test("thiếu token cấu hình bị từ chối 503", async () => {
  createServer();
  expect(await request("POST", "/webhook/grafana", {}, payload())).toMatchObject({ status: 503 });
});

test("token sai bị từ chối 401", async () => {
  process.env.SIGNALS_WEBHOOK_TOKEN = "correct-token";
  createServer();
  expect(await request("POST", "/webhook/grafana", { "x-signal-token": "wrong-token" }, payload())).toMatchObject({ status: 401 });
});

test("token đúng gọi emit và trả 200", async () => {
  process.env.SIGNALS_WEBHOOK_TOKEN = "correct-token";
  const emitted: Signal[] = [];
  createServer(emitted);
  expect(await request("POST", "/webhook/grafana", { "x-signal-token": "correct-token" }, payload())).toEqual({ status: 200, body: { ok: true, emitted: 1 } });
  expect(emitted).toHaveLength(1);
  expect(emitted[0]).toMatchObject({ source: "grafana", kind: "alert.firing", ts: NOW });
});

test("health không cần token", async () => {
  createServer();
  expect(await request("GET", "/health")).toEqual({ status: 200, body: { ok: true, uptimeMs: 0, lastSignalAt: NOW } });
});

test("body quá 1MB trả 413", async () => {
  process.env.SIGNALS_WEBHOOK_TOKEN = "correct-token";
  createServer();
  expect(await request("POST", "/webhook/grafana", { "x-signal-token": "correct-token" }, JSON.stringify({ alerts: [], padding: "x".repeat(1024 * 1024) }))).toMatchObject({ status: 413 });
});

test("path lạ trả 404", async () => {
  createServer();
  expect(await request("GET", "/không-tồn-tại")).toMatchObject({ status: 404 });
});

// Regression 2026-08-13: lớp đếm-khi-stream KHÔNG chạy dưới Bun (shim node:http nuốt throw
// giữa stream → trả 200 rỗng). Lớp content-length chặn trước khi đọc nên đúng trên mọi runtime.
test("content-length khai quá 1MB bị chặn trước khi đọc body", async () => {
  process.env.SIGNALS_WEBHOOK_TOKEN = "correct-token";
  createServer();
  // body rỗng, chỉ KHAI content-length lớn → vẫn phải 413, không được đụng tới stream.
  const res = await request("POST", "/webhook/grafana", {
    "x-signal-token": "correct-token",
    "content-length": String(2 * 1024 * 1024),
  });
  expect(res).toMatchObject({ status: 413, body: { ok: false, error: "body-too-large" } });
});

test("content-length rác không chặn nhầm request hợp lệ", async () => {
  process.env.SIGNALS_WEBHOOK_TOKEN = "correct-token";
  const emitted: Signal[] = [];
  createServer(emitted);
  const res = await request("POST", "/webhook/grafana", { "x-signal-token": "correct-token", "content-length": "khong-phai-so" }, payload());
  expect(res.status).toBe(200);
  expect(emitted).toHaveLength(1);
});

// Regression 2026-08-13: emit trả `failed` mà server vẫn 200 thì Grafana coi như đã giao xong
// và không retry — alert mất đúng lúc Slack đang sự cố.
test("có signal failed thì trả 502 để Grafana còn retry", async () => {
  process.env.SIGNALS_WEBHOOK_TOKEN = "correct-token";
  handler = undefined;
  startSignalServer(0, {
    now: () => NOW,
    emit: async (): Promise<Outcome> => ({ action: "failed", reason: "post-failed" }),
    serverFactory: (nextHandler) => {
      handler = nextHandler;
      return { listen: () => {}, close: () => {}, address: () => ({ port: 1 }) };
    },
  });
  const res = await request("POST", "/webhook/grafana", { "x-signal-token": "correct-token" }, payload());
  expect(res).toMatchObject({ status: 502, body: { ok: false, error: "post-failed", failed: 1 } });
});

// --- bind host ------------------------------------------------------------
// Grafana chạy ở VM106 (LAN khác), nên bus phải bind được IP Tailscale chứ không chỉ loopback.

interface Bound {
  host: string;
  attempts: number;
  fail: (code: string) => Promise<void>;
}

interface BindProbe {
  bound: Bound[];
  reported: string[];
}

/** Mỗi lần `startSignalServer` tạo một instance thì probe ghi lại host + listener lỗi của nó. */
function startWithBindProbe(): BindProbe {
  const bound: Bound[] = [];
  const reported: string[] = [];
  startSignalServer(8788, {
    now: () => NOW,
    bindRetryDelayMs: 0,
    onBindFailure: (message) => reported.push(message),
    emit: async (): Promise<Outcome> => ({ action: "emitted", tier: "notify", degraded: false }),
    serverFactory: () => {
      let onError: ((error: NodeJS.ErrnoException) => void) | undefined;
      const entry: Bound = {
        host: "",
        attempts: 0,
        fail: async (code) => {
          onError?.(Object.assign(new Error(code), { code }));
          await new Promise((resolve) => setTimeout(resolve, 0)); // retry đi qua setTimeout
        },
      };
      bound.push(entry);
      return {
        listen: (_port: number, host: string) => {
          entry.host = host;
          entry.attempts += 1;
        },
        close: () => {},
        address: () => ({ port: 8788 }),
        on: (_event: "error", listener: (error: NodeJS.ErrnoException) => void) => {
          onError = listener;
        },
      };
    },
  });
  return { bound, reported };
}

test("mặc định chỉ bind loopback", () => {
  delete process.env.SIGNALS_HOST;
  expect(startWithBindProbe().bound.map((b) => b.host)).toEqual(["127.0.0.1"]);
});

// Loopback KHÔNG được mất khi thêm IP tailnet: deploy health check và dead-man switch
// đều gọi 127.0.0.1.
test("SIGNALS_HOST bind THÊM địa chỉ, không thay loopback", () => {
  process.env.SIGNALS_HOST = "100.105.144.109";
  expect(startWithBindProbe().bound.map((b) => b.host)).toEqual(["127.0.0.1", "100.105.144.109"]);
  delete process.env.SIGNALS_HOST;
});

test("SIGNALS_HOST trùng loopback thì không tạo instance thừa", () => {
  process.env.SIGNALS_HOST = "127.0.0.1";
  expect(startWithBindProbe().bound).toHaveLength(1);
  delete process.env.SIGNALS_HOST;
});

// Mac Mini boot: pm2 có thể chạy trước khi Tailscale cấp IP.
test("IP tailnet chưa lên thì thử lại, hết kiên nhẫn thì báo — loopback không bị đụng", async () => {
  process.env.SIGNALS_HOST = "100.105.144.109";
  const probe = startWithBindProbe();
  const [loopback, tailnet] = probe.bound;
  for (let i = 0; i < 11; i += 1) await tailnet.fail("EADDRNOTAVAIL");
  expect(tailnet.attempts).toBe(11); // 1 lần đầu + 10 lần thử lại
  expect(tailnet.host).toBe("100.105.144.109"); // không lén đổi sang loopback
  expect(loopback.attempts).toBe(1); // instance loopback không bị kéo theo
  expect(probe.reported).toHaveLength(1);
  delete process.env.SIGNALS_HOST;
});

// Regression: `listen` báo lỗi qua event chứ không throw. Chỉ log rồi bỏ qua thì process vẫn
// sống, log vẫn ghi "listening", mà không socket nào nhận webhook — cảnh báo mất im lặng.
test("port bị chiếm thì phải báo ra ngoài", async () => {
  process.env.SIGNALS_HOST = "100.105.144.109";
  const probe = startWithBindProbe();
  for (let i = 0; i < 11; i += 1) await probe.bound[1].fail("EADDRINUSE");
  expect(probe.reported).toHaveLength(1);
  expect(probe.reported[0]).toContain("EADDRINUSE");
  delete process.env.SIGNALS_HOST;
});

// Báo lỗi mà ném thì không được kéo sập luôn tiến trình.
test("onBindFailure ném lỗi vẫn không làm sập process", async () => {
  process.env.SIGNALS_HOST = "100.105.144.109";
  let onError: ((error: NodeJS.ErrnoException) => void) | undefined;
  startSignalServer(8788, {
    now: () => NOW,
    bindRetryDelayMs: 0,
    onBindFailure: () => {
      throw new Error("slack chết");
    },
    emit: async (): Promise<Outcome> => ({ action: "emitted", tier: "notify", degraded: false }),
    serverFactory: () => ({
      listen: () => {},
      close: () => {},
      address: () => ({ port: 8788 }),
      on: (_event: "error", listener: (error: NodeJS.ErrnoException) => void) => {
        onError = listener;
      },
    }),
  });
  for (let i = 0; i < 11; i += 1) {
    expect(() => onError?.(Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" }))).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  delete process.env.SIGNALS_HOST;
});
