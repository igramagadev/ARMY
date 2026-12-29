import {
  ButtonStyle,
  ChatInputCommandInteraction,
  GuildMember,
  SlashCommandBuilder,
  type Guild,
  type User,
} from "discord.js";
import { settings } from "../config/settings.js";
import { countShots, getUser } from "../database/db.js";
import { plainName } from "../utils/personnel.js";
import { EXTRA_REPORTS, kindTitle, type ExtraReportKind, type ReportKind } from "../utils/reports.js";
import { memberRankName } from "../utils/roles.js";
import { iso, mskStartOfDay, mskStartOfWeek, parseStoredTime } from "../utils/time.js";
import { actionRow, button, containerOf, line, profileSection, text, EPHEMERAL_V2, type ContainerPart } from "../utils/ui.js";
import type { AppInteraction } from "./interact.js";

type ProfilePage = "card" | "vvk" | "supply" | "reports";

function positionOf(member: GuildMember): string {
  for (const [name, roleId] of Object.entries(settings().positionRoleIds)) {
    if (roleId && member.roles.cache.has(roleId)) return name;
  }
  return "";
}

function counts(userId: string, kind: ReportKind): { day: number; week: number; total: number } {
  return {
    day: countShots(userId, kind, iso(mskStartOfDay())),
    week: countShots(userId, kind, iso(mskStartOfWeek())),
    total: countShots(userId, kind, null),
  };
}

function tabs(userId: string, page: ProfilePage) {
  const style = (name: ProfilePage) => page === name ? ButtonStyle.Primary : ButtonStyle.Secondary;
  return actionRow(
    button(`profile:card:${userId}`, "Карточка", style("card")),
    button(`profile:vvk:${userId}`, "ВВК и присяга", style("vvk")),
    button(`profile:supply:${userId}`, "Поставки и ограбления", style("supply")),
    button(`profile:reports:${userId}`, "Другие отчёты", style("reports")),
  );
}

function statBlock(title: string, row: { day: number; week: number; total: number }): ContainerPart[] {
  return [
    text(`# ${title}`),
    text(`**Сегодня**  ${row.day}\n**Неделя**  ${row.week}\n**Всего**  ${row.total}`),
  ];
}

async function profileCard(guildId: string, user: User, page: ProfilePage) {
  const guild = user.client.guilds.cache.get(guildId) ?? await user.client.guilds.fetch(guildId).catch(() => null);
  const member = guild ? await guild.members.fetch(user.id).catch(() => null) : null;
  const stored = getUser(user.id);
  const rank = (member && guild ? memberRankName(member, guild) : null) || stored?.rank || "Не указано";
  const livePosition = member ? positionOf(member) : "";
  const position = livePosition || stored?.positionName || "Нет";
  const since = stored?.positionSince && stored.positionName === (livePosition || stored.positionName)
    ? parseStoredTime(stored.positionSince)
    : null;
  const name = stored?.nickname && stored.nickname !== "Не указан"
    ? stored.nickname
    : (member ? plainName(member.displayName) : user.username);
  const sinceLabel = since ? `<t:${Math.floor(since.getTime() / 1000)}:D>` : "не зафиксировано";
  const parts: ContainerPart[] = [];
  if (page === "vvk") parts.push(...statBlock("ВВК и присяга", counts(user.id, "vvk")));
  else if (page === "supply") parts.push(...statBlock(kindTitle(page), counts(user.id, page)));
  else if (page === "reports") {
    const rows = (Object.keys(EXTRA_REPORTS) as ExtraReportKind[]).map((kind) => {
      const row = counts(user.id, kind);
      const title = kind === "post" ? "Посты (баллы)" : kindTitle(kind);
      return `**${title}** · сегодня ${row.day} · неделя ${row.week} · всего ${row.total}`;
    });
    parts.push(text("# Другие отчёты"), text(rows.join("\n")));
  }
  else {
    const avatar = (member ?? user).displayAvatarURL({ extension: "png", size: 128 });
    parts.push(
      profileSection(`**${name}**\n${rank}`, avatar),
      line(),
      text(`**Static**  ${stored?.staticId || "Не указан"}\n**Должность**  ${position}\n**В должности**  ${sinceLabel}`),
    );
  }
  parts.push(line(), tabs(user.id, page));
  return containerOf(...parts);
}

export async function registerProfileCommand(guild: Guild): Promise<void> {
  const data = new SlashCommandBuilder()
    .setName("profile")
    .setDescription("Звание, должность и личная статистика отчётов")
    .addUserOption((option) => option.setName("сотрудник").setDescription("Чей профиль открыть"));
  const commands = await guild.commands.fetch();
  const existing = commands.find((command) => command.name === "profile");
  if (existing) await existing.edit(data);
  else await guild.commands.create(data);
}

export async function handleProfileCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild || interaction.guildId !== settings().guildId) {
    await interaction.reply({ components: [containerOf(text("Профиль доступен только на сервере."))], flags: EPHEMERAL_V2 });
    return;
  }
  const picked = interaction.options.getUser("сотрудник") ?? interaction.user;
  await interaction.reply({
    components: [await profileCard(interaction.guildId, picked, "card")],
    flags: EPHEMERAL_V2,
  });
}

export async function handleProfileInteraction(interaction: AppInteraction): Promise<boolean> {
  if (!interaction.isButton() || !interaction.customId.startsWith("profile:")) return false;
  const [, page, userId] = interaction.customId.split(":");
  const selected: ProfilePage = page === "vvk" || page === "supply" || page === "reports" ? page : "card";
  if (!interaction.guild || interaction.guildId !== settings().guildId || !userId) {
    await interaction.reply({ components: [containerOf(text("Профиль доступен только на сервере."))], flags: EPHEMERAL_V2 });
    return true;
  }
  const user = await interaction.client.users.fetch(userId).catch(() => null);
  if (!user) {
    await interaction.reply({ components: [containerOf(text("Военнослужащий не найден."))], flags: EPHEMERAL_V2 });
    return true;
  }
  await interaction.update({
    components: [await profileCard(interaction.guildId, user, selected)],
    flags: EPHEMERAL_V2,
  });
  return true;
}
