import { Guild, GuildMember, User } from "discord.js";
import { settings } from "../config/settings.js";
import { addAuditRecord, addToBlacklist, getUser, removeFromBlacklist } from "../database/db.js";
import { createLogger } from "../utils/logger.js";
import { blacklistDeadline, discordReason, fitNickname, getNicknameAndRolesForRank, plainName, sanitizeUserText, statusNick } from "../utils/personnel.js";
import { canManageRole, memberDepartment, memberRankName, reportSecurity, resolveTextChannel, roleCanBeGranted, sendComponents } from "../utils/roles.js";
import { containerOf, line, spread, text, type ContainerPart } from "../utils/ui.js";

const logger = createLogger("bot.helpers");

async function blacklistChannel(guild: Guild) {
  return resolveTextChannel(guild, settings().blacklistChannelId);
}

function scheduleRoster(guild: Guild): void {
  void import("../utils/roster.js").then(({ updateBlacklistRoster }) => updateBlacklistRoster(guild)).catch((error: unknown) => {
    logger.exception("Не удалось обновить состав ЧС", error);
  });
}

export async function giveBlacklist(
  guild: Guild,
  member: GuildMember | null,
  input: {
    userId: string;
    nickname: string;
    staticId: string;
    reason: string;
    duration: string;
    addedBy: User;
  },
): Promise<string[]> {
  const errors: string[] = [];
  const [expiresAt, durationError] = blacklistDeadline(input.duration);
  if (durationError) return [durationError];
  const durationDisplay = expiresAt ? input.duration.trim() : "Навсегда";
  const nickname = sanitizeUserText(input.nickname);
  const staticId = sanitizeUserText(input.staticId);
  const reason = sanitizeUserText(input.reason);
  addToBlacklist(
    input.userId,
    plainName(nickname),
    staticId || "Не указан",
    reason,
    input.addedBy.id,
    input.addedBy.tag,
    expiresAt ? expiresAt.toISOString().replace(/\.\d{3}Z$/, "+00:00") : null,
  );

  if (member) {
    const botMember = guild.members.me;
    const role = settings().blacklistRoleId ? guild.roles.cache.get(settings().blacklistRoleId) ?? null : null;
    if (!role) errors.push("Роль ЧС не найдена");
    else if (roleCanBeGranted(botMember, role)) {
      try {
        if (!member.roles.cache.has(role.id)) {
          await member.roles.add(role, discordReason("ЧС", input.addedBy.id, input.userId));
        }
      } catch (error) {
        errors.push(`Роль ЧС: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else errors.push("Роль ЧС выше роли бота");
    try {
      await member.setNickname(
        statusNick("Уволен + ЧС", nickname || member.displayName),
        discordReason("ЧС ник", input.addedBy.id, input.userId),
      );
    } catch (error) {
      errors.push(`Ник ЧС: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const pings = settings().blacklistPingRoles.filter(Boolean).map((roleId) => `<@&${roleId}>`).join(" ");
  const mention = member ? member.toString() : `<@${input.userId}>`;
  const actorName = input.addedBy.displayName;
  const parts: ContainerPart[] = [];
  if (pings) parts.push(text(pings));
  parts.push(
    text("# Чёрный список"),
    line(),
    ...spread([
      ["Сотрудник", `${plainName(nickname)} | ${staticId || "Не указан"} | ${mention}`],
      ["Выдал", `${actorName} | ${input.addedBy.toString()}`],
      ["Срок", durationDisplay],
      ["Причина", reason],
    ]),
  );
  const channel = await blacklistChannel(guild);
  if (!channel) errors.push("Канал ЧС не найден");
  else {
    try {
      await sendComponents(channel, containerOf(...parts), { parse: [], roles: settings().blacklistPingRoles.filter(Boolean) });
    } catch (error) {
      logger.error(`Не удалось отправить уведомление в ЧС: ${error instanceof Error ? error.message : String(error)}`);
      errors.push(`Канал ЧС: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!addAuditRecord({
    action: "Чёрный список",
    targetUserId: input.userId,
    targetUserName: nickname || input.userId,
    targetStaticId: staticId,
    reason: `${durationDisplay}. ${reason}`,
    performedById: input.addedBy.id,
    performedByName: input.addedBy.tag,
  })) errors.push("Запись аудита не сохранена");
  scheduleRoster(guild);
  await reportSecurity(guild, `Чёрный список: user=${input.userId} actor=${input.addedBy.id} срок=${durationDisplay}`);
  return errors;
}

export async function takeBlacklist(
  guild: Guild,
  userId: string,
  reason: string,
  actor: User | null,
): Promise<string[]> {
  const errors: string[] = [];
  const cleanReason = sanitizeUserText(reason);
  const member = guild.members.cache.get(userId) ?? await guild.members.fetch(userId).catch(() => null);
  if (member) {
    const botMember = guild.members.me;
    const role = settings().blacklistRoleId ? guild.roles.cache.get(settings().blacklistRoleId) ?? null : null;
    if (role && member.roles.cache.has(role.id)) {
      if (canManageRole(botMember, role)) {
        try {
          await member.roles.remove(role, discordReason("Снятие ЧС", actor?.id ?? "0", userId));
        } catch (error) {
          errors.push(`Снять роль ЧС: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else errors.push("Роль ЧС выше роли бота");
    }
    const fired = settings().firedRoleId ? guild.roles.cache.get(settings().firedRoleId) ?? null : null;
    try {
      const user = getUser(userId);
      const base = plainName(user?.nickname && user.nickname !== "Не указан" ? user.nickname : member.displayName);
      const rank = memberRankName(member, guild);
      let nick = base.slice(0, 32);
      if (fired && member.roles.cache.has(fired.id)) {
        nick = statusNick("Уволен", base);
      } else if (user?.status === "active" && rank) {
        const [positionNick] = getNicknameAndRolesForRank(base, rank, memberDepartment(member, guild));
        nick = fitNickname(positionNick.split(" | ", 1)[0], base);
      }
      await member.setNickname(nick, discordReason("Снятие ЧС ник", actor?.id ?? "0", userId));
    } catch (error) {
      errors.push(`Ник: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  removeFromBlacklist(userId);
  const mention = member ? member.toString() : `<@${userId}>`;
  const actorLine = actor ? actor.toString() : "срок истёк";
  const channel = await blacklistChannel(guild);
  if (channel) {
    try {
      await sendComponents(channel, containerOf(
        text("# Снятие с чёрного списка"),
        line(),
        ...spread([
          ["Сотрудник", mention],
          ["Причина", cleanReason],
          ["Инициатор", actorLine],
        ]),
      ), { parse: ["users"] });
    } catch (error) {
      logger.error(`Не удалось отправить снятие ЧС: ${error instanceof Error ? error.message : String(error)}`);
      errors.push(`Канал ЧС: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (settings().blacklistChannelId) errors.push("Канал ЧС не найден");
  if (!addAuditRecord({
    action: "Снятие ЧС",
    targetUserId: userId,
    targetUserName: member?.displayName ?? userId,
    reason: cleanReason,
    performedById: actor?.id ?? "0",
    performedByName: actor?.tag ?? "срок истёк",
  })) errors.push("Запись аудита не сохранена");
  scheduleRoster(guild);
  return errors;
}
