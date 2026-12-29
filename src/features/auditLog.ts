import type { Guild, GuildMember, User } from "discord.js";
import { settings } from "../config/settings.js";
import { sanitizeUserText } from "../utils/personnel.js";
import { resolveTextChannel } from "../utils/roles.js";
import { containerOf, line, profileSection, spread, text, V2_FLAG, type ContainerPart } from "../utils/ui.js";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("bot.audit");

const TITLES: Record<string, string> = {
  "принимает": "Принятие на службу",
  "увольняет": "Увольнение со службы",
  "понижает": "Понижение в звании",
  "повышает": "Повышение в звании",
  "переводит": "Перевод по отделам",
};

export function buildAuditContainer(input: {
  actionVerb: string;
  performer: GuildMember | User;
  target: GuildMember | User;
  staticId?: string | null;
  oldRank?: string | null;
  newRank?: string | null;
  reason?: string | null;
  issuedRoles?: string | null;
  removedRoles?: string | null;
  oldDepartment?: string | null;
  newDepartment?: string | null;
  submittedBy?: string | null;
}) {
  const actionTitle = TITLES[input.actionVerb.toLocaleLowerCase("ru")] ?? "Действие кадрового аудита";
  const staticId = sanitizeUserText(input.staticId ?? "") || null;
  const oldRank = sanitizeUserText(input.oldRank ?? "") || null;
  const newRank = sanitizeUserText(input.newRank ?? "") || null;
  const reason = sanitizeUserText(input.reason ?? "") || null;
  const oldDepartment = sanitizeUserText(input.oldDepartment ?? "") || null;
  const newDepartment = sanitizeUserText(input.newDepartment ?? "") || null;
  const issuedRoles = sanitizeUserText(input.issuedRoles ?? "") || null;
  const removedRoles = sanitizeUserText(input.removedRoles ?? "") || null;
  const rows: Array<[string, string]> = [
    ["Действие", actionTitle],
    ["Исполнитель", `${input.performer.toString()} (${input.performer.id})`],
  ];
  if (input.submittedBy) rows.push(["Подал рапорт:", input.submittedBy]);
  rows.push(["Сотрудник", `${input.target.toString()} (${input.target.id})`]);
  if (staticId) rows.push(["Static ID", `\`${staticId}\``]);
  if (oldRank && newRank) rows.push(["Было", oldRank], ["Стало", newRank]);
  else if (newRank) rows.push(["Звание", newRank]);
  if (oldDepartment && newDepartment) rows.push(["Из отдела", oldDepartment], ["В отдел", newDepartment]);
  if (removedRoles) rows.push(["Снятые роли", removedRoles]);
  if (issuedRoles) rows.push(["Выданные роли", issuedRoles]);
  if (reason) rows.push(["Причина/Рапорт", reason]);
  const stamp = Math.floor(Date.now() / 1000);
  const avatar = "displayAvatarURL" in input.target ? input.target.displayAvatarURL({ size: 256 }) : "";
  const parts: ContainerPart[] = [
    text(`# Журнал — ${actionTitle}`),
    text("*Единая запись кадрового аудита*"),
  ];
  if (avatar) {
    parts.push(profileSection(`**Сотрудник:** ${input.target.toString()}\n**ID:** \`${input.target.id}\``, avatar));
  }
  parts.push(line(), ...spread(rows), line(), text(`**Время:** <t:${stamp}:F> (<t:${stamp}:R>)`));
  return containerOf(...parts);
}

export async function postAuditContainer(guild: Guild, container: ReturnType<typeof buildAuditContainer>): Promise<boolean> {
  const channel = await resolveTextChannel(guild, settings().auditLogChannelId);
  if (!channel) {
    logger.warn(`Канал аудита ${settings().auditLogChannelId} не найден`);
    return false;
  }
  try {
    await channel.send({
      components: [container],
      flags: V2_FLAG,
      allowedMentions: { parse: ["users"] },
    });
    return true;
  } catch (error) {
    logger.error(`Ошибка отправки контейнера аудита: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
