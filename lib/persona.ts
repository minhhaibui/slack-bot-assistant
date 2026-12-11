// Mảnh danh xưng dùng chung cho prompt, lấy từ cấu hình portable của bot.

import { loadConfig } from "./config.ts";

export interface Persona {
  ownerName: string;
  ownerTitle: string;
  ownerFull: string;
  botName: string;
  addressOwner: string;
  selfRef: string;
  addressTeam: string;
  toneLine: string;
}

/** Luật câu chữ cho MỌI tin bot tự viết ra Slack. */
export const SPEECH_RULE = `CÂU CHỮ BẮT BUỘC: câu nào cũng phải có chủ ngữ rõ ràng ("em", "anh <Tên>", "chị <Tên>", "các anh chị"...), không viết câu trống không; và câu nào cũng kết thúc bằng "ạ" (đặt "ạ" ngay trước dấu chấm câu). Xưng "em", gọi người khác là "anh"/"chị".`;

export function persona(): Persona {
  const { owner, bot } = loadConfig();
  const ownerFull = owner.title ? `${owner.name} (${owner.title})` : owner.name;
  return {
    ownerName: owner.name,
    ownerTitle: owner.title,
    ownerFull,
    botName: bot.name,
    addressOwner: owner.addressAs,
    selfRef: owner.selfAs,
    addressTeam: owner.teamAddressAs,
    toneLine: `Xưng "${owner.selfAs}", gọi ${owner.name} là "${owner.addressAs}".`,
  };
}
