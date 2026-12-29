import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "lybbot-"));
process.env.DATABASE_PATH = path.join(dir, "bot.db");
process.env.DISCORD_BOT_TOKEN = "test";
process.env.GUILD_ID = "1";
process.env.LEADER_ID = "";
process.env.RANKS = "Рядовой,Сержант,Капитан";
process.env.RANKS_MAP = "Рядовой:10,Сержант:11,Капитан:12";

const database = await import("../src/database/db.ts");
const personnel = await import("../src/utils/personnel.ts");
const settingsModule = await import("../src/config/settings.ts");

describe("security controls", { concurrency: 1 }, () => {
  before(() => {
    settingsModule.loadSettings();
    database.initDb();
  });

  after(() => {
    database.closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });

  it("КД склада учитывает выдачи и самообслуживание, пропускает отказы и ожидающие заявки", () => {
    const base = { author: "777", kind: "stock" as const, roles: [], users: [], body: "" };
    database.storeServiceForm({ ...base, id: "701", created: 100, state: "rejected" });
    assert.equal(database.lastStockIssue(base.author), 0);
    database.storeServiceForm({ ...base, id: "702", created: 200, state: "approved", issuedAt: 300 });
    database.storeServiceForm({ ...base, id: "703", created: 400, state: "rejected" });
    database.storeServiceForm({ ...base, id: "704", created: 500, state: "pending" });
    assert.equal(database.lastStockIssue(base.author), 300);
    database.storeServiceForm({ ...base, id: "705", kind: "audit", created: 600, state: "approved" });
    assert.equal(database.lastStockIssue(base.author), 600);
    assert.equal(database.lastStockIssue("778"), 0);
  });

  it("uses the position title as the nickname prefix", () => {
    const [nickname, position] = personnel.getNicknameAndRolesForRank("Мага", "Сержант", "Силы специальных операций");
    assert.equal(nickname, "Стажер ССО | Мага");
    assert.equal(position, "Стажер ССО");
    assert.equal(personnel.getNicknameAndRolesForRank("Мага", "Рядовой", "Военная академия")[0], "ВА | Мага");
    const shortened = personnel.fitNickname("Стажер роты охраны и обеспечения", "Иван Иванов");
    assert.equal(shortened, "Стажер РОиО | Иван Иванов");
  });

  it("проверяет звание и пять полных суток текущей службы", async () => {
    const { ticketRefusal } = await import("../src/features/services.ts");
    const start = new Date("2026-12-01T10:00:00Z");
    const limit = Date.parse("2026-12-06T10:00:00Z");
    assert.ok(ticketRefusal("Рядовой", start, limit));
    assert.ok(ticketRefusal("Сержант", start, limit - 1));
    assert.equal(ticketRefusal("Сержант", start, limit), null);
    assert.equal(ticketRefusal("Капитан", start, limit), null);
    assert.ok(ticketRefusal("Капитан", null, limit));
    database.addOrUpdateUser("913", "Иван", "913", "Сержант", "active");
    const since = database.currentServiceStart("913");
    assert.ok(since);
    database.addOrUpdateUser("913", "Иван", "913", "Капитан", "active");
    assert.deepEqual(database.currentServiceStart("913"), since);
    database.addOrUpdateUser("913", "Иван", "913", "Капитан", "fired");
    assert.equal(database.currentServiceStart("913"), null);
  });

  it("uses ВА, ВБП and short names within the nickname limit", async () => {
    const { leaveNickname, dutyNickname } = await import("../src/utils/roles.ts");
    assert.equal(personnel.getNicknameAndRolesForRank("Мага", "Ефрейтор", "Нет")[0], "ВА | Мага");
    assert.equal(personnel.getNicknameAndRolesForRank("Мага", "Младший сержант", "Военная академия")[0], "ВБП | Мага");
    const end = Date.now() + 86400000;
    const base = "Меркурий Туманов";
    const expected = leaveNickname(end, base);
    assert.ok(expected.length <= 32);
    assert.ok(expected.endsWith(" | Меркурий Т."));
    database.storeServiceForm({id:"901", author:"902", kind:"ic", state:"active", created:Date.now(), end,
      start:Date.now()-1, roles:[], users:[], body:"", nickname:"ВБП | Меркурий Т."});
    const normal = personnel.fitNickname("Оперативник ССО",base);
    assert.equal(dutyNickname("902",base,normal,false),expected);
    assert.equal(database.serviceForm("901")?.nickname,"ВБП | Меркурий Т.");
    assert.equal(dutyNickname("902",base,normal),expected);
    assert.equal(database.serviceForm("901")?.nickname,normal);
  });

  it("requires independent transfer approvals and persists votes", async () => {
    const {transferVoteError} = await import("../src/features/departments.ts");
    const row = { userId:"123", source:"ССО", destination:"ВП", rank:"Сержант", recipientIds:[],
      state:"pending" as const, certificateNumber:"123", name:"Иван Иванов", outgoing:"456" };
    assert.ok(transferVoteError(row,"123","incoming",true,true));
    assert.ok(transferVoteError(row,"456","incoming",true,true));
    assert.ok(transferVoteError(row,"789","incoming",true,false));
    assert.equal(transferVoteError(row,"789","incoming",false,true),null);
    database.saveTransfer("1000",row);
    assert.equal(database.getTransfer("1000")?.outgoing,"456");
    database.saveTransfer("1000",{...row,state:"rejected"});
    assert.equal(database.pendingTransfer("123"),null);
  });

  it("sanitize breaks mentions and fences", () => {
    const text = personnel.sanitizeUserText("```@everyone <@123> <\u202eabc");
    assert.equal(text.includes("```"), false);
    assert.equal(text.includes("@everyone"), false);
    assert.equal(text.includes("<@123>"), false);
    assert.equal(text.includes("\u202e"), false);
  });

  it("docs url allows https only", () => {
    assert.equal(personnel.validateDocsUrl("https://example.com/a"), true);
    assert.equal(personnel.validateDocsUrl("javascript:alert(1)"), false);
    assert.equal(personnel.validateDocsUrl("data:text/html,hi"), false);
    assert.equal(personnel.validateDocsUrl("https://localhost"), false);
  });

  it("rank ceiling protects leader and higher rank", () => {
    assert.equal(personnel.rankCeilingRefusal(5, 3, false, false), null);
    assert.notEqual(personnel.rankCeilingRefusal(3, 5, false, false), null);
    assert.notEqual(personnel.rankCeilingRefusal(9, 1, false, true), null);
    assert.equal(personnel.rankCeilingRefusal(-1, 9, true, true), null);
  });

  it("command refusal does not write and lets senior past ancestor", () => {
    assert.equal(database.linkUserParent("2", "1"), true);
    const before = database.countTreeNodes();
    const blocked = database.commandRefusal("2", "1", false);
    const allowed = database.commandRefusal("2", "1", true);
    assert.equal(blocked?.includes("предком"), true);
    assert.equal(allowed, null);
    assert.equal(database.countTreeNodes(), before);
    database.commandRefusal("99", "100", false);
    assert.equal(database.getUser("99"), null);
  });

  it("stores snowflake ids exactly", () => {
    const id = "1367604321801343229";
    database.addOrUpdateUser(id, "Ник", "10", "Рядовой", "active");
    assert.equal(database.getUser(id)?.userId, id);
  });

  it("blacklist check fails closed when database is closed", () => {
    database.addToBlacklist("5", "Ник", "1", "причина", "9", "actor");
    assert.equal(database.isBlacklisted("5"), true);
    database.setDatabaseConnectorForTests(() => {
      throw new Error("locked");
    });
    try {
      assert.throws(() => database.isBlacklisted("5"), database.DatabaseCheckError);
      assert.throws(() => database.getLastPromotionTime("5"), database.DatabaseCheckError);
    } finally {
      database.setDatabaseConnectorForTests(null);
    }
  });

  it("recent limit and stuck claims reopen", () => {
    const messageId = "50";
    const appId = database.addApplication("7", "user", "ник", "10", "Рядовой", "Собеседование", messageId);
    assert.ok(appId > 0);
    assert.equal(database.countRecent("application", "7", 24), 1);
    assert.notEqual(database.claimApplication(messageId), null);
    const [apps] = database.reopenStuckClaims(null);
    assert.ok(apps >= 1);
    assert.equal(database.getApplicationByMessageId(messageId)?.status, "pending");
  });

  it("pass request is stored and a stuck claim reopens", () => {
    const messageId = "1576203189617819839";
    const id = database.addPass({
      userId: "42",
      userName: "user",
      identity: "Иван Иванов | 4510",
      purpose: "Единоразовый въезд на территорию ВС РФ",
      startsAt: "30.11.2026 21:00",
      endsAt: "30.11.2026 21:30",
      copyName: "udostoverenie.jpg",
      messageId,
    });
    assert.ok(id > 0);
    assert.equal(database.countRecent("pass", "42", 24), 1);
    assert.equal(database.getPassByMessageId(messageId)?.identity, "Иван Иванов | 4510");
    assert.notEqual(database.claimPass(messageId), null);
    assert.equal(database.claimPass(messageId), null);
    const [, , passes] = database.reopenStuckClaims(null);
    assert.ok(passes >= 1);
    assert.equal(database.getPassByMessageId(messageId)?.status, "pending");
    database.deletePass(id);
    assert.equal(database.getPassByMessageId(messageId), null);
  });

  it("stores department applications with at most one pending per member", () => {
    const userId = "1576203189617819888";
    assert.equal(database.createDepartmentApplication("801", userId, "Военная полиция", "Причина"), true);
    assert.equal(database.createDepartmentApplication("802", userId, "Военный комиссариат", "Другая причина"), false);
    database.bindDepartmentApplication("801", "1576203358069588098");
    assert.equal(database.getDepartmentApplication("801")?.messageId, "1576203358069588098");
    database.finishDepartmentApplication("801", "approved", "600");
    database.finishDepartmentApplication("801", "rejected", "601");
    assert.equal(database.getDepartmentApplication("801")?.status, "approved");
    assert.equal(database.createDepartmentApplication("802", userId, "Военный комиссариат", "Другая причина"), true);
  });

  it("staff blacklist flag is single use", () => {
    const messageId = "80";
    const saved = database.addStaffRequest({
      messageId,
      targetId: "7",
      targetMention: "<@7>",
      action: "Fire",
      reason: "рапорт",
      oldRank: "Сержант",
      newRank: "",
      wantBl: true,
      blDuration: "15 дней",
      submitterId: "3",
    });
    assert.ok(saved > 0);
    database.updateStaffRequestStatus(messageId, "approved");
    const first = database.consumeStaffBlacklist(messageId);
    const second = database.consumeStaffBlacklist(messageId);
    assert.notEqual(first, null);
    assert.equal(first?.targetId, "7");
    assert.equal(second, null);
  });
});

describe("формы штаба", () => {
  it("считает отпуск по Москве включительно и отгул через полночь", async () => {
    const { leavePeriod } = await import("../src/features/services.ts");
    const now = Date.parse("2026-12-14T12:00Z");
    assert.deepEqual(leavePeriod("14.12.2026", "14.12.2026", false, now), {
      start: Date.parse("2026-12-13T21:00Z"), end: Date.parse("2026-12-14T21:00Z"),
    });
    assert.equal(leavePeriod("31.02.2027", "01.03.2027", false, now), null);
    assert.equal(leavePeriod("15.12.2026", "14.12.2026", false, now), null);
    assert.equal(leavePeriod("23:45", "00:30", true, now)?.end, Date.parse("2026-12-14T21:30Z"));
  });

  it("читает интервал и норму своей роли", async () => {
    const { memoRules } = await import("../src/features/services.ts");
    const rules = memoRules("Запрос 1 раз в 4 часа\n▬▬▬▬\nНорма <@&11>\n3 предмета\n▬▬▬▬\nНорма <@&22>\n5 предметов", ["11"]);
    assert.equal(rules.hours, 4);
    assert.match(rules.norms, /3 предмета/);
    assert.doesNotMatch(rules.norms, /5 предметов/);
  });

  it("проверяет точный идентификатор кнопки, а не упоминание в тексте", async () => {
    const { componentTreeHasId } = await import("../src/utils/ui.ts");
    assert.equal(componentTreeHasId([{ toJSON: () => ({content:"service:ic"}) }], "service:ic"), false);
    assert.equal(componentTreeHasId([{ components:[{custom_id:"service:ic"}] }], "service:ic"), true);
  });
});

describe("Нормы склада", () => {
  const memo = `Запрос 1 раз в 3 часа
▬▬▬▬
Норма <@&11>
2 единицы
15 обезболов
Натики получаются сотрудниками ССО раз в 2 суток.
▬▬▬▬
<@&22>
3 еденицы оружия
1500 материалов
2 стака обезбола
4 стака 100% аптек
Нато пулеметы / Ревики / РПК 16 - выдаются только с разрешения
<@&33>`;

  it("выбирает отдельную норму, суммирует позиции и отклоняет неизвестные строки", async () => {
    const { memoRules, stockError } = await import("../src/utils/stock.ts");
    const rules = memoRules(memo, ["11", "22"]);
    assert.equal(stockError(rules, "4.1 - 1500 материалов\n2 стака обезбола\n4 стака 100% аптек", 0), null);
    for (const bad of ["1 обезбол", "2 АУГа\n2 натика", "1000 материалов\n501 материал", "1 материал\n1 мусор", "0 материалов", "1.5 материала", "1 АУГ и 2 ревика"]) {
      assert.ok(stockError(rules, bad, 0), bad);
    }
    assert.ok(stockError(memoRules(memo, []), "1 АУГ", 0));
    assert.ok(stockError(memoRules("", ["11"]), "1 АУГ", 0));
  });

  it("проверяет ССО, интервал выдачи натиков и разрешение командования", async () => {
    const { memoRules, stockError } = await import("../src/utils/stock.ts");
    const rules = memoRules(memo, ["11", "22"]);
    assert.ok(stockError(memoRules(memo, ["22"]), "1 натик", 0));
    assert.ok(stockError(rules, "1 натик", Date.now() - 86400000));
    assert.equal(stockError(rules, "1 натик", Date.now() - 172800000), null);
    assert.ok(stockError(rules, "1 РПК 16", 0, ["22"]));
    assert.equal(stockError(rules, "1 РПК 16", 0, ["33"]), null);
  });
});

it("скрин военника доступен только одобрившему и только до записи в реестр", async () => {
  const {canAttachTicket, renderService, ticketRecord} = await import("../src/features/services.ts");
  const f = { id:"123456789012345678", author:"123", reviewer:"456", kind:"ticket" as const,
    state:"approved" as const, body:"Рапорт", roles:[], users:[], created:1,
    ticketInfo:{ name:"Иван Иванов", number:"123456", rank:"Сержант", days:5 } };
  assert.equal(canAttachTicket(f, "456"), true);
  assert.equal(canAttachTicket(f, "123"), false);
  assert.equal(canAttachTicket({...f,state:"rejected"}, "456"), false);
  assert.equal(canAttachTicket({...f,kind:"stock"}, "456"), false);
  assert.match(JSON.stringify(renderService(f)), /service:proof:123456789012345678/);
  const closed = {...f, auditId:"990"};
  assert.equal(canAttachTicket(closed, "456"), false);
  assert.doesNotMatch(JSON.stringify(renderService(closed)), /service:proof/);
  const record = JSON.stringify(ticketRecord(f,"Пётр Петров | 654-321", Date.UTC(2026,11,28,21)));
  for (const field of ["Иван Иванов | 123-456","Пётр Петров | 654-321","Сержант","5 дней","29.12.2026","attachment://ticket.jpg"])
    assert.ok(record.includes(field));
});
