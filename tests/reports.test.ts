import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { dHashFromGray, hammingHex, sameShot } from "../src/utils/imagehash.ts";
import { parseVerdict, parseVvkVerdict } from "../src/features/reportVision.ts";
import { claimedNumbers, expectedNumbers, money, numberLabel, postPoints, reachedAchievements, weeklyBonus } from "../src/utils/reports.ts";
import { weekCloseWindow } from "../src/utils/time.ts";

const dir = mkdtempSync(path.join(tmpdir(), "armylyb-reports-"));
process.env.DATABASE_PATH = path.join(dir, "bot.db");
process.env.DISCORD_BOT_TOKEN = "test";
process.env.GUILD_ID = "1";
process.env.LEADER_ID = "";
process.env.RANKS = "Рядовой,Ефрейтор,Сержант";
process.env.RANKS_MAP = "Рядовой:10,Ефрейтор:11,Сержант:12";

const database = await import("../src/database/db.ts");

describe("отчёты", { concurrency: 1 }, () => {
  before(() => {
    database.initDb();
  });

  after(() => {
    database.closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });

  it("сохраняет баллы комплекта и откатывает комплект с повторным скрином", () => {
    const input = {
      messageId: "801", userId: "70", kind: "post" as const,
      hashes: ["post-start", "post-end"], rejected: 0, points: 3,
    };
    assert.equal(database.storeReport(input).status, "saved");
    assert.equal(database.countShots("70", "post", null), 3);
    const replay = database.storeReport({ ...input, messageId: "802", hashes: ["post-new", "post-end"] });
    assert.equal(replay.status, "saved");
    assert.equal(database.countShots("70", "post", null), 3);
    assert.ok(!database.listShotHashes().includes("post-new"));
  });

  describe("ВВК и присяга", () => {
  it("премия каждые 10 ВВК и присяг", () => {
    assert.equal(weeklyBonus("vvk", 0).earned, 0);
    assert.equal(weeklyBonus("vvk", 9).earned, 0);
    assert.equal(weeklyBonus("vvk", 9).nextIn, 1);
    assert.equal(weeklyBonus("vvk", 10).earned, 50_000);
    assert.equal(weeklyBonus("vvk", 10).nextIn, 10);
    assert.equal(weeklyBonus("vvk", 25).earned, 100_000);
    assert.equal(weeklyBonus("vvk", 25).nextIn, 5);
  });

  it("ачивки ВВК и присяги отдельные и разовые", () => {
    assert.deepEqual(reachedAchievements("vvk", 49).map((item) => item.code), []);
    assert.deepEqual(reachedAchievements("vvk", 50).map((item) => item.code), ["vvk-50"]);
    assert.deepEqual(reachedAchievements("vvk", 250).map((item) => item.reward), [150_000, 400_000]);
    assert.equal(reachedAchievements("vvk", 500).at(-1)?.reward, 750_000);
    assert.equal(database.grantAchievement("7", "vvk-50", 150_000), true);
    assert.equal(database.grantAchievement("7", "vvk-50", 150_000), false);
  });

  it("один отчёт и один скрин считаются один раз", () => {
    const first = database.storeReport({ messageId: "501", userId: "7", kind: "vvk", hashes: ["d:vvk-a"], rejected: 1 });
    assert.equal(first.status, "saved");
    assert.equal(database.countShots("7", "vvk", null), 1);
    const replay = database.storeReport({ messageId: "501", userId: "7", kind: "vvk", hashes: ["d:vvk-b"], rejected: 0 });
    assert.equal(replay.status, "duplicate-message");
    assert.equal(database.countShots("7", "vvk", null), 1);
    const duplicate = database.storeReport({ messageId: "502", userId: "8", kind: "vvk", hashes: ["d:vvk-a"], rejected: 0 });
    assert.equal(duplicate.status, "saved");
    if (duplicate.status === "saved") assert.deepEqual(duplicate.duplicates, ["d:vvk-a"]);
    assert.equal(database.countShots("8", "vvk", null), 0);
    assert.equal(database.countShots("7", "vvk", "2999-01-01T00:00:00+00:00"), 0);
  });
  });

  describe("поставки", () => {
  it("премия каждые 20 поставок", () => {
    assert.equal(weeklyBonus("supply", 19).earned, 0);
    assert.equal(weeklyBonus("supply", 19).nextIn, 1);
    assert.equal(weeklyBonus("supply", 20).earned, 40_000);
    assert.equal(weeklyBonus("supply", 40).earned, 80_000);
    assert.equal(money(40_000), "40 000");
  });

  it("ачивки поставок не смешиваются с ВВК и присягой", () => {
    assert.deepEqual(reachedAchievements("supply", 99).map((item) => item.code), []);
    assert.equal(reachedAchievements("supply", 100)[0]?.reward, 100_000);
    assert.equal(reachedAchievements("supply", 500)[1]?.reward, 300_000);
    assert.equal(reachedAchievements("supply", 1000).at(-1)?.reward, 500_000);
    assert.equal(reachedAchievements("supply", 1000).some((item) => item.kind === "vvk"), false);
  });

  it("поставка не увеличивает счётчик ВВК и присяги", () => {
    const vvkBefore = database.countShots("7", "vvk", null);
    const stored = database.storeReport({ messageId: "601", userId: "7", kind: "supply", hashes: ["d:supply-a", "d:supply-b"], rejected: 0 });
    assert.equal(stored.status, "saved");
    assert.equal(database.countShots("7", "supply", null), 2);
    assert.equal(database.countShots("7", "vvk", null), vvkBefore);
    const reused = database.storeReport({ messageId: "602", userId: "7", kind: "supply", hashes: ["d:vvk-a"], rejected: 0 });
    assert.equal(reused.status, "saved");
    if (reused.status === "saved") assert.deepEqual(reused.duplicates, ["d:vvk-a"]);
    assert.equal(database.countShots("7", "supply", null), 2);
  });
  });
});

describe("проверка скрина", () => {
  it("считает только полные полчаса подтверждённого поста", () => {
    assert.equal(postPoints("19:00", "19:29"), 0);
    assert.equal(postPoints("19:00", "19:30"), 1);
    assert.equal(postPoints("19:00", "20:05"), 2);
    assert.equal(postPoints("23:40", "00:20"), 0);
    assert.equal(postPoints("23:40", "00:20", true), 1);
  });

  it("номер продолжает личный счёт", () => {
    assert.deepEqual(claimedNumbers("6"), [6]);
    assert.deepEqual(claimedNumbers("поставка 6-10"), [6, 7, 8, 9, 10]);
    assert.deepEqual(expectedNumbers(5, 1), [6]);
    assert.deepEqual(expectedNumbers(5, 5), [6, 7, 8, 9, 10]);
    assert.equal(numberLabel(expectedNumbers(5, 5)), "6-10");
    assert.equal(claimedNumbers("просто скрин"), null);
  });

  it("итог недели выходит в воскресенье вечером", () => {
    assert.ok(weekCloseWindow(new Date("2026-11-22T20:30:00Z")));
    assert.equal(weekCloseWindow(new Date("2026-11-21T20:30:00Z")), null);
  });

  it("вердикт модели читается только из json", () => {
    assert.deepEqual(parseVerdict('{"ok":true,"reason":"поставка видна"}'), { ok: true, reason: "поставка видна" });
    assert.equal(parseVerdict("```json\n{\"ok\":false,\"reason\":\"это ВВК\"}\n```")?.ok, false);
    assert.equal(parseVerdict("не знаю"), null);
    assert.deepEqual(parseVvkVerdict('{"ok":true,"role":"oath","reason":"присяга"}'), { ok: true, role: "oath", reason: "присяга" });
    assert.equal(parseVvkVerdict('{"ok":true,"role":"other","reason":"мем"}')?.ok, false);
  });

  it("похожие кадры совпадают, разные нет", () => {
    const rising = new Uint8Array(9 * 8);
    const falling = new Uint8Array(9 * 8);
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 9; x += 1) {
        rising[y * 9 + x] = x;
        falling[y * 9 + x] = 20 - x;
      }
    }
    const light = dHashFromGray(9, 8, rising);
    const dark = dHashFromGray(9, 8, falling);
    assert.equal(hammingHex(light, light), 0);
    assert.equal(sameShot(`d:${light}`, `d:${light}`), true);
    assert.equal(sameShot(`d:${light}`, `d:${dark}`), false);
  });
});
