import { expect, test } from "bun:test";
import { parseGrafanaWebhook } from "./grafana.ts";

const NOW = Date.UTC(2026, 7, 13, 3, 0, 0);

test("parse nhiều alert và dùng status của từng alert", () => {
  const signals = parseGrafanaWebhook(
    {
      status: "firing",
      alerts: [
        {
          status: "firing",
          labels: { alertname: "HighCPU", instance: "vm131", severity: "critical" },
          annotations: { summary: "CPU 95%", description: "CPU quá cao" },
          valueString: "95.2",
          generatorURL: "https://grafana.avada.net/alert/1",
          startsAt: "2026-08-13T02:00:00Z",
        },
        {
          status: "resolved",
          labels: { alertname: "DiskSpace", severity: "warning" },
          annotations: { description: "Đã hết đầy đĩa" },
          startsAt: "2026-08-13T02:02:00Z",
        },
      ],
    },
    NOW
  );

  expect(signals).toHaveLength(2);
  expect(signals[0]).toMatchObject({
    kind: "alert.firing",
    entity: "HighCPU:vm131",
    title: "CPU 95%",
    severity: "critical",
    ts: Date.parse("2026-08-13T02:00:00Z"),
  });
  expect(signals[1]).toMatchObject({ kind: "alert.resolved", entity: "DiskSpace:-", title: "DiskSpace", severity: "warn" });
});

test("payload rác hoặc alert thiếu field bắt buộc trả mảng rỗng", () => {
  expect(parseGrafanaWebhook(null, NOW)).toEqual([]);
  expect(parseGrafanaWebhook({ alerts: {} }, NOW)).toEqual([]);
  expect(parseGrafanaWebhook({ alerts: [{ status: "firing", labels: {} }] }, NOW)).toEqual([]);
  expect(parseGrafanaWebhook({ alerts: [{ status: "pending", labels: { alertname: "CPU" } }] }, NOW)).toEqual([]);
});

test("thiếu hoặc lỗi startsAt dùng now truyền vào", () => {
  const [missing, invalid] = parseGrafanaWebhook(
    {
      alerts: [
        { status: "firing", labels: { alertname: "Missing" } },
        { status: "resolved", labels: { alertname: "Invalid" }, startsAt: "không-phải-iso" },
      ],
    },
    NOW
  );
  expect(missing.ts).toBe(NOW);
  expect(invalid.ts).toBe(NOW);
});

test("map severity đủ critical, warn và info", () => {
  const signals = parseGrafanaWebhook(
    {
      alerts: [
        { status: "firing", labels: { alertname: "Critical", severity: "critical" } },
        { status: "firing", labels: { alertname: "Warn", severity: "warn" } },
        { status: "firing", labels: { alertname: "Info", severity: "minor" } },
      ],
    },
    NOW
  );
  expect(signals.map((signal) => signal.severity)).toEqual(["critical", "warn", "info"]);
});
