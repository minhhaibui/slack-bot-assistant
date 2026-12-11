// Tầng Haiku cho luồng mention/reply chủ + nhắc 24h. Mọi lượt chạy đều `noTools`
// (cùng ranh giới bảo mật như lib/route.ts: input có thể do người khác viết → không cho chạm file).

import { runClaude } from "./llm.ts";
import { loadConfig } from "./config.ts";
import { extractJson } from "./parse.ts";
import { shortText, type OwnerCommand } from "./mentionsFormat.ts";
import { persona, SPEECH_RULE } from "./persona.ts";

const T = 90_000;

async function ask(prompt: string): Promise<any | null> {
  const r = await runClaude(prompt, "haiku", { noTools: true, timeoutMs: T });
  if (r.exitCode !== 0 || !r.stdout) return null;
  return extractJson(r.stdout);
}

/** Tóm tắt câu chủ đã viết cho từng thread → dòng "chủ: <tóm tắt>" trong digest.
 *  Gộp cả batch vào 1 lượt Haiku (1 call/nhịp, không phải 1 call/thread). */
export async function summarizeOwnerLines(
  items: { n: number; text: string }[]
): Promise<Record<number, string>> {
  const fallback = Object.fromEntries(items.map((i) => [i.n, shortText(i.text, 90)]));
  if (!items.length) return fallback;
  const { ownerFull, addressOwner } = persona();
  const j = await ask(
    `Tóm tắt NGẮN từng tin nhắn ${ownerFull} đã viết trong Slack, để ${addressOwner} nhớ ra mình đã hỏi gì.
Mỗi tóm tắt: tiếng Việt có dấu, TỐI ĐA 12 từ, giữ đúng ý hỏi/giao việc, KHÔNG thêm thông tin.
Giữ nguyên mã <@U...> nếu có. Không đoán, không trả lời câu hỏi.

${items.map((i) => `[${i.n}] ${i.text}`).join("\n")}

Trả về DUY NHẤT JSON: {"1":"...","2":"..."} (key = số trong ngoặc vuông).`
  );
  if (!j) return fallback;
  const out: Record<number, string> = { ...fallback };
  for (const i of items) {
    const v = j[String(i.n)] ?? j[i.n];
    if (typeof v === "string" && v.trim()) out[i.n] = shortText(v.trim(), 120);
  }
  return out;
}

/** Phân xử lệnh chủ gõ trong digest khi regex không chắc.
 *  Hỏng/không rõ → "read_all" (chốt sổ, KHÔNG nhắn gì ra ngoài) — sai kiểu này chỉ mất 1 lần báo,
 *  còn đoán bừa sang per_item là nhắn nhầm vào thread người khác bằng chính tên chủ. */
export async function classifyCommand(text: string, maxN: number): Promise<OwnerCommand> {
  const { ownerName, ownerFull, addressOwner } = persona();
  const j = await ask(
    `${ownerFull} vừa trả lời trong channel tổng hợp, nơi trợ lý vừa liệt kê ${maxN} việc ĐÁNH SỐ 1..${maxN}.
Xác định ${addressOwner} muốn gì:
- "ok_all": đồng ý/ừ cho TẤT CẢ, muốn trợ lý ừ hộ vào mọi thread.
- "per_item": nói riêng cho từng số (vd "số 2 nhắc Tùng giúp anh").
- "read_all": chỉ báo đã đọc/đã nắm, KHÔNG cần nhắn gì ra ngoài.

Tin nhắn của ${ownerName}:
"""${text}"""

Trả về DUY NHẤT JSON:
{"kind":"ok_all|per_item|read_all","items":[{"n":1,"text":"nội dung sẽ nhắn vào thread số 1"}]}
- items CHỈ có khi kind="per_item"; n phải trong 1..${maxN}; text là câu sẽ nhắn (giữ nguyên lời ${ownerName}, không bịa).
- Không chắc → {"kind":"read_all"}.`
  );
  const kind = j?.kind;
  if (kind === "ok_all") return { kind: "ok_all" };
  if (kind === "per_item" && Array.isArray(j.items)) {
    const items = j.items
      .filter((x: any) => Number.isInteger(x?.n) && x.n >= 1 && x.n <= maxN && typeof x.text === "string" && x.text.trim())
      .map((x: any) => ({ n: x.n, text: String(x.text).trim() }));
    if (items.length) return { kind: "per_item", items };
  }
  return { kind: "read_all" };
}

export interface AssignmentDetect {
  assign: boolean;
  content: string;
  assignees: string[];
  deadline: string | null;
}

const BOT_UID = loadConfig().bot.slackUserId;

/** Chủ vừa viết một loạt message — cái nào là GIAO VIỆC CÓ HẠN cho người khác?
 *  Chấm theo LÔ (20 message/lượt Haiku): chủ viết ~80 tin/2 ngày, hỏi từng tin là vừa chậm vừa tốn. */
export async function detectAssignments(
  items: { n: number; text: string }[],
  today: string
): Promise<Record<number, AssignmentDetect>> {
  const out: Record<number, AssignmentDetect> = {};
  for (let i = 0; i < items.length; i += 20) {
    const chunk = items.slice(i, i + 20);
    const { ownerFull, addressOwner, botName } = persona();
    const j = await ask(
      `Hôm nay: ${today}. Dưới đây là các tin nhắn Slack do ${ownerFull} viết. Với TỪNG tin, xác định
đó có phải ${addressOwner} GIAO VIỆC cho một người CỤ THỂ hay không.

Tính là giao việc khi có CẢ HAI:
(a) yêu cầu làm một việc cụ thể (làm, gửi, check, fix, handle, chuẩn bị, chốt, liên hệ…);
(b) có người nhận rõ ràng — được mention <@U...>, gọi đúng tên, hoặc tin nhắn ở DM 1-1.
Thời hạn KHÔNG bắt buộc: có thì ghi vào "deadline", không có thì để null.

KHÔNG tính: hỏi thăm/bàn luận/chia sẻ link, thông báo chung, cảm ơn, tự nhắc mình,
việc giao cho trợ lý <@${BOT_UID}> (${botName}), hoặc câu chỉ trả lời/đồng ý ("ok", "đúng rồi").

${chunk.map((c) => `[${c.n}] ${c.text}`).join("\n")}

Trả về DUY NHẤT JSON, key = số trong ngoặc vuông, CHỈ chứa tin là giao việc:
{"3":{"content":"tóm tắt việc ≤15 từ","assignees":["tên riêng hoặc <@U...>"],"deadline":"YYYY-MM-DD HH:MM hoặc null"}}
assignees CHỈ nhận tên riêng hoặc mã <@U...>. TUYỆT ĐỐI không trả đại từ ("e", "em", "ae", "mn",
"mọi người", "team") — không biết tên thì trả [].
Không tin nào là giao việc → {}.`
    );
    if (!j) continue;
    for (const c of chunk) {
      const v = j[String(c.n)] ?? j[c.n];
      if (!v || typeof v.content !== "string" || !v.content.trim()) continue;
      out[c.n] = {
        assign: true,
        content: shortText(v.content.trim(), 120),
        assignees: Array.isArray(v.assignees) ? v.assignees.filter((x: any) => typeof x === "string").slice(0, 5) : [],
        deadline: typeof v.deadline === "string" && v.deadline ? v.deadline : null,
      };
    }
  }
  return out;
}

const NUDGE_FALLBACK = (content: string) => `Dạ anh/chị ơi, em hỏi thăm việc "${content}" tới đâu rồi ạ?`;

/** Soạn câu nhắc bằng giọng BOT (trợ lý của chủ): luôn xưng "em", gọi người nhận là "anh"/"chị". */
export async function draftNudge(content: string, who: string, deadline: string | null): Promise<string> {
  const { ownerName, ownerFull } = persona();
  const r = await runClaude(
    `Viết MỘT câu nhắc việc bằng tiếng Việt, đóng vai trợ lý của ${ownerFull} hỏi thăm tiến độ một đồng nghiệp trong Slack.

Việc: ${content}
Tên người nhận: ${who || "(không rõ — đừng gọi tên)"}
Hạn: ${deadline ?? "không có"}
Bối cảnh: anh ${ownerName} nhờ hôm qua, tới giờ chưa thấy hồi âm.

XƯNG HÔ BẮT BUỘC: xưng "em"; gọi người nhận là "anh" hoặc "chị" (đoán theo tên, không đoán được thì "anh/chị"). TUYỆT ĐỐI không gọi ai là "em/bạn", không xưng "anh/chị/tôi/mình".
${SPEECH_RULE}
Giọng: ngắn, lễ phép, đời thường. KHÔNG emoji, KHÔNG trách móc, KHÔNG giải thích. Chỉ hỏi tiến độ. Tối đa 22 từ.
Nếu biết tên thì mở đầu bằng "Anh <Tên> ơi," hoặc "Chị <Tên> ơi,".

Mẫu đúng giọng:
- "Anh Vũ ơi, em hỏi thăm vụ báo lại khách tới đâu rồi ạ?"
- "Chị Hạnh ơi, chị sync phần KB lên brain xong chưa ạ?"
- "Dạ anh/chị ơi, em hỏi vụ gửi báo giá sao rồi ạ?"

Trả về DUY NHẤT câu đó, không ngoặc kép, không thêm gì khác.`,
    "haiku",
    { noTools: true, timeoutMs: T }
  );
  const line = r.stdout.split("\n").map((s) => s.trim()).filter(Boolean).pop();
  if (r.exitCode !== 0 || !line || line.length > 200) return NUDGE_FALLBACK(content);
  return line.replace(/^["']|["']$/g, "");
}
