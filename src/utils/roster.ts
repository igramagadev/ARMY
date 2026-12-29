import { Guild, MessageFlags, type GuildTextBasedChannel, type Message } from "discord.js";
import { settings } from "../config/settings.js";
import { getBlacklist, getUser } from "../database/db.js";
import { createLogger } from "./logger.js";
import { parseStoredTime } from "./time.js";
import { containerOf, line, text } from "./ui.js";
import { getMemberRankIndex, resolveTextChannel, sendComponents } from "./roles.js";

const logger = createLogger("bot.roster");
const LEADERSHIP_RANKS = new Set(["майор", "подполковник"]);
const POSITION_PRIORITY = [
  "начальник цппс",
  "заместитель начальника цппс",
  "помощник начальника цппс",
  "начальник курс",
  "старший преподаватель",
  "преподаватель",
  "инструктор",
  "секретарь",
  "стажёр",
];

function isCourseChief(roleNames: string[]): boolean {
  return roleNames.some((name) => {
    const folded = name.toLocaleLowerCase("ru");
    return folded.includes("начальник") && folded.includes("курс");
  });
}

function cppsBucket(rank: string, roleNames: string[]): "leadership" | "senior" | "teachers" {
  if (LEADERSHIP_RANKS.has((rank || "").trim().toLocaleLowerCase("ru"))) return "leadership";
  if (isCourseChief(roleNames)) return "senior";
  return "teachers";
}

function cppsPositionLabel(roleNames: string[]): string {
  const matches = roleNames.filter((name) => {
    const folded = name.toLocaleLowerCase("ru");
    return folded.includes("цппс") || (folded.includes("начальник") && folded.includes("курс"));
  });
  if (matches.length === 0) return "";
  const score = (label: string) => {
    const folded = label.toLocaleLowerCase("ru");
    if (folded.includes("начальник") && folded.includes("курс")) return 3;
    const index = POSITION_PRIORITY.findIndex((token) => folded.includes(token));
    return index >= 0 ? index : POSITION_PRIORITY.length;
  };
  matches.sort((left, right) => score(left) - score(right));
  return matches[0] ?? "";
}

function rosterLine(mention: string, name: string, rank: string, position: string, staticId: string): string {
  const shownName = name.trim() || "Без имени";
  const shownRank = rank.trim() || "—";
  const shownPosition = position.trim() || "—";
  let shownStatic = staticId.trim();
  if (!shownStatic || ["Не указан", "—", "-"].includes(shownStatic)) shownStatic = "—";
  return `- ${mention} · **${shownName}** — ${shownRank} · ${shownPosition} · \`${shownStatic}\``;
}

function sectionText(title: string, lines: string[]): string {
  return `### ${title}\n${lines.length ? lines.join("\n") : "- никого"}`;
}

function splitText(value: string, limit = 3900): string[] {
  if (value.length <= limit) return [value];
  const chunks: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const row of value.split("\n")) {
    const piece = `${row}\n`;
    if (current.length && size + piece.length > limit) {
      chunks.push(current.join("").trimEnd());
      current = [piece];
      size = piece.length;
    } else {
      current.push(piece);
      size += piece.length;
    }
  }
  if (current.length) chunks.push(current.join("").trimEnd());
  return chunks;
}

function isRosterMessage(message: Message): boolean {
  if (message.flags.has(MessageFlags.IsComponentsV2)) return true;
  if ((message.content || "").trim() === "Состав ЦППС") return true;
  return message.attachments.some((attachment) => attachment.name === "roster.png");
}

export async function updateCppsRoster(guild: Guild): Promise<void> {
  if (!settings().rosterChannelId) return;
  await guild.members.fetch().catch(() => null);
  const channel = await resolveTextChannel(guild, settings().rosterChannelId);
  if (!channel) return;
  const firstDept = Object.entries(settings().departmentRoleIds)[0];
  if (!firstDept) return;
  const [deptName, roleId] = firstDept;
  const role = roleId ? guild.roles.cache.get(roleId) : undefined;
  if (!role) return;
  const grouped: Record<"leadership" | "senior" | "teachers", Array<{ rankIndex: number; name: string; line: string }>> = {
    leadership: [],
    senior: [],
    teachers: [],
  };
  for (const member of role.members.values()) {
    if (member.user.bot) continue;
    const stored = getUser(member.id);
    const rankIndex = getMemberRankIndex(member, guild);
    const rank = rankIndex >= 0 ? (settings().ranks[rankIndex] ?? "") : (stored?.rank ?? "").trim();
    const roleNames = [...member.roles.cache.values()].map((item) => item.name);
    const bucket = cppsBucket(rank, roleNames);
    let position = cppsPositionLabel(roleNames);
    if (!position && bucket === "senior") position = "Начальник курса";
    else if (!position && bucket === "teachers") position = "Преподаватель";
    let personal = (stored?.nickname ?? "").trim();
    if (!personal || personal === "Не указан") personal = member.displayName;
    grouped[bucket].push({
      rankIndex,
      name: personal,
      line: rosterLine(member.toString(), personal, rank, position, stored?.staticId ?? ""),
    });
  }
  for (const people of Object.values(grouped)) {
    people.sort((left, right) => right.rankIndex - left.rankIndex || left.name.localeCompare(right.name, "ru"));
  }
  const sections: Array<[string, string[]]> = [
    [`Руководство · ${grouped.leadership.length}`, grouped.leadership.map((item) => item.line)],
    [`Старший состав · ${grouped.senior.length}`, grouped.senior.map((item) => item.line)],
    [`Преподаватели · ${grouped.teachers.length}`, grouped.teachers.map((item) => item.line)],
  ];
  const total = grouped.leadership.length + grouped.senior.length + grouped.teachers.length;
  const blocks = [
    text(`# Состав ${deptName}`),
    text(`Военнослужащих в подразделении: **${total}**`),
    line(),
  ];
  sections.forEach(([title, lines], index) => {
    if (index) blocks.push(line("large"));
    for (const chunk of splitText(sectionText(title, lines))) blocks.push(text(chunk));
  });
  const components = [containerOf(...blocks)];
  try {
    const history = await channel.messages.fetch({ limit: 30 });
    let latest: Message | null = null;
    const stale: Message[] = [];
    for (const message of history.values()) {
      if (message.author.id !== guild.members.me?.id || !isRosterMessage(message)) continue;
      if (!latest && message.flags.has(MessageFlags.IsComponentsV2)) latest = message;
      else stale.push(message);
    }
    if (latest) {
      try {
        await latest.edit({ content: null, components, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
      } catch (error) {
        logger.exception("Не удалось обновить состав ЦППС, отправляю заново", error);
        await sendComponents(channel, components);
        stale.push(latest);
      }
    } else await sendComponents(channel, components);
    for (const message of stale) {
      await message.delete().catch(() => undefined);
    }
  } catch (error) {
    logger.exception("Не удалось отправить состав ЦППС", error);
  }
}

function formatUntil(value: string | null): string {
  const raw = (value ?? "").trim();
  if (!raw) return "бессрочно";
  const moment = parseStoredTime(raw);
  if (!moment) return raw;
  return `<t:${Math.floor(moment.getTime() / 1000)}:D>`;
}

function blacklistLine(userId: string, nickname: string, staticId: string, reason: string, expiresAt: string | null): string {
  const name = nickname.trim() || "Без имени";
  let shownStatic = staticId.trim();
  if (!shownStatic || ["Не указан", "—", "-"].includes(shownStatic)) shownStatic = "—";
  let why = (reason || "—").split(/\s+/).join(" ");
  if (why.length > 80) why = `${why.slice(0, 77)}...`;
  return `- <@${userId}> · **${name}** — \`${shownStatic}\` · ${formatUntil(expiresAt)} · ${why}`;
}

function blacklistPages(lines: string[]): string[][] {
  if (lines.length === 0) return [[]];
  const pages: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const row of lines) {
    const piece = row.length + 1;
    if (current.length && size + piece > 3700) {
      pages.push(current);
      current = [row];
      size = piece;
    } else {
      current.push(row);
      size += piece;
    }
  }
  if (current.length) pages.push(current);
  return pages;
}

async function existingV2(channel: GuildTextBasedChannel, guild: Guild): Promise<Message[]> {
  const history = await channel.messages.fetch({ limit: 50 });
  const found: Message[] = [];
  for (const message of history.values()) {
    if (message.author.id !== guild.members.me?.id) continue;
    if (message.flags.has(MessageFlags.IsComponentsV2)) found.push(message);
  }
  return found.reverse();
}

export async function updateBlacklistRoster(guild: Guild): Promise<void> {
  const channel = await resolveTextChannel(guild, settings().blacklistRosterChannelId);
  if (!channel) return;
  const dated: Array<[string, string]> = [];
  const permanent: Array<[string, string]> = [];
  for (const row of getBlacklist()) {
    const lineText = blacklistLine(row.userId, row.nickname, row.staticId, row.reason, row.expiresAt);
    if ((row.expiresAt ?? "").trim()) dated.push([row.expiresAt ?? "", lineText]);
    else permanent.push([(row.nickname || "").toLocaleLowerCase("ru"), lineText]);
  }
  dated.sort((left, right) => left[0].localeCompare(right[0]));
  permanent.sort((left, right) => left[0].localeCompare(right[0], "ru"));
  const lines = [...dated.map((item) => item[1]), ...permanent.map((item) => item[1])];
  const pages = blacklistPages(lines);
  const messages = pages.map((pageLines, index) => {
    const header = pages.length === 1
      ? `Человек в списке: **${lines.length}**`
      : `Человек в списке: **${lines.length}** · ${index + 1}/${pages.length}`;
    return containerOf(
      text("# Чёрный список"),
      text(header),
      line(),
      text(pageLines.length ? pageLines.join("\n") : "- никого"),
    );
  });
  try {
    const existing = await existingV2(channel, guild);
    for (let index = 0; index < messages.length; index += 1) {
      const component = messages[index];
      if (!component) continue;
      const message = existing[index];
      if (message) {
        await message.edit({
          content: null,
          components: [component],
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: { parse: [] },
        });
      } else await sendComponents(channel, component);
    }
    for (const message of existing.slice(messages.length)) {
      await message.delete().catch(() => undefined);
    }
  } catch (error) {
    logger.exception("Не удалось отправить чёрный список", error);
  }
}
