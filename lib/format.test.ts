import { describe, expect, test } from "bun:test";
import { toMrkdwn, splitForSlack, SLACK_LIMIT } from "./format.ts";

describe("toMrkdwn", () => {
  test("đậm **x** -> *x*, KHÔNG để sót hai sao", () => {
    expect(toMrkdwn("Doanh thu **tăng 20%** rồi")).toBe("Doanh thu *tăng 20%* rồi");
    expect(toMrkdwn("__cũng đậm__")).toBe("*cũng đậm*");
  });

  test("nghiêng *x* -> _x_ nhưng không phá đậm", () => {
    expect(toMrkdwn("*nghiêng*")).toBe("_nghiêng_");
    expect(toMrkdwn("**đậm** và *nghiêng*")).toBe("*đậm* và _nghiêng_");
  });

  test("heading -> đậm (Slack không có heading)", () => {
    expect(toMrkdwn("## Kết quả")).toBe("*Kết quả*");
    expect(toMrkdwn("# A\n\n### B")).toBe("*A*\n\n*B*");
  });

  test("link [text](url) -> <url|text>", () => {
    expect(toMrkdwn("xem [báo cáo](https://a.co/b)")).toBe("xem <https://a.co/b|báo cáo>");
  });

  test("bullet -> •, gạch ngang -> kẻ", () => {
    expect(toMrkdwn("- một\n- hai")).toBe("• một\n• hai");
    expect(toMrkdwn("a\n\n---\n\nb")).toBe("a\n\n──────────\n\nb");
  });

  test("gạch ngang ~~x~~ -> ~x~", () => {
    expect(toMrkdwn("~~bỏ~~")).toBe("~bỏ~");
  });

  test("KHÔNG đụng vào nội dung trong code", () => {
    expect(toMrkdwn("```\n**giữ nguyên** [a](b)\n```")).toBe("```\n**giữ nguyên** [a](b)\n```");
    expect(toMrkdwn("dùng `**literal**` nhé")).toBe("dùng `**literal**` nhé");
  });

  test("bảng -> code block để thẳng cột", () => {
    const out = toMrkdwn("| a | b |\n|---|---|\n| 1 | 2 |");
    expect(out.startsWith("```")).toBe(true);
    expect(out).toContain("| 1 | 2 |");
    expect(out).not.toContain("|---|");
  });
});

describe("splitForSlack", () => {
  test("ngắn thì giữ nguyên 1 message, không thêm nhãn", () => {
    expect(splitForSlack("ngắn")).toEqual(["ngắn"]);
  });

  test("rỗng -> không gửi gì", () => {
    expect(splitForSlack("   ")).toEqual([]);
  });

  test("dài thì cắt nhiều phần, phần nào cũng dưới limit", () => {
    const parts = splitForSlack(Array.from({ length: 400 }, (_, i) => `dòng số ${i}`).join("\n"));
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(SLACK_LIMIT);
  });

  test("có đánh số phần khi bị cắt", () => {
    const parts = splitForSlack("x".repeat(200) + "\n" + "y\n".repeat(3000));
    expect(parts[0]).toContain("(phần 1/");
    expect(parts.at(-1)).toContain(`(phần ${parts.length}/${parts.length})`);
  });

  test("không mất chữ nào khi cắt", () => {
    const src = Array.from({ length: 500 }, (_, i) => `dòng ${i}`).join("\n");
    const joined = splitForSlack(src)
      .map((p) => p.replace(/\n_\(phần \d+\/\d+\)_$/, ""))
      .join("\n");
    expect(joined).toBe(src);
  });

  test("cắt giữa code block thì đóng và mở lại fence", () => {
    const parts = splitForSlack("```js\n" + "console.log(1);\n".repeat(400) + "```");
    expect(parts.length).toBeGreaterThan(1);
    // mỗi phần phải có số ``` chẵn → không phần nào hở fence
    for (const p of parts) expect((p.match(/```/g) ?? []).length % 2).toBe(0);
    expect(parts[1].startsWith("```js")).toBe(true);
  });

  test("1 dòng dài hơn cả limit vẫn cắt được", () => {
    const parts = splitForSlack("z".repeat(SLACK_LIMIT * 3));
    expect(parts.length).toBeGreaterThan(2);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(SLACK_LIMIT);
  });
});
