import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearConfigCache } from "./config.ts";
import { persona } from "./persona.ts";

test("persona lấy danh xưng từ bot config", () => {
  const dir = mkdtempSync("/tmp/elon-persona-");
  const path = join(dir, "bot.jsonc");
  const previous = process.env.BOT_CONFIG_PATH;
  try {
    writeFileSync(path, '{ "owner": { "name": "Linh", "title": "CTO", "addressAs": "chị", "selfAs": "mình", "teamAddressAs": "bạn" }, "bot": { "name": "nova" } }');
    process.env.BOT_CONFIG_PATH = path;
    clearConfigCache();
    expect(persona()).toEqual({
      ownerName: "Linh",
      ownerTitle: "CTO",
      ownerFull: "Linh (CTO)",
      botName: "nova",
      addressOwner: "chị",
      selfRef: "mình",
      addressTeam: "bạn",
      toneLine: 'Xưng "mình", gọi Linh là "chị".',
    });
    writeFileSync(path, '{ "owner": { "name": "Linh", "title": "" } }');
    clearConfigCache();
    expect(persona().ownerFull).toBe("Linh");
  } finally {
    if (previous === undefined) delete process.env.BOT_CONFIG_PATH;
    else process.env.BOT_CONFIG_PATH = previous;
    clearConfigCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
