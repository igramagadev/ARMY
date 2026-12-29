import { createHash } from "node:crypto";
import {
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  type Client,
  type Guild,
  type GuildMember,
} from "discord.js";
import { settings } from "../config/settings.js";
import {
  countShotsInRange,
  nextReportWeekNumber,
  saveWeekSummary,
  weekSummaryPosted,
  weekChannelPosted,
  saveWeekChannel,
} from "../database/db.js";
import { createLogger } from "../utils/logger.js";
import { kindTitle, REPORT_KINDS, type ReportKind } from "../utils/reports.js";
import { resolveTextChannel } from "../utils/roles.js";
import { iso, mskStartOfDay, mskStartOfMonth, mskStartOfWeek, weekCloseWindow } from "../utils/time.js";
import { containerOf, text, EPHEMERAL_V2, V2_FLAG } from "../utils/ui.js";

const logger = createLogger("bot.reports");
let posting = false;

function isCommandLead(member: GuildMember): boolean {
  const chief = settings().commandChiefRoleId;
  if (chief && member.roles.cache.has(chief)) return true;
  return settings().commandDeputyRoleIds.some((roleId) => roleId && member.roles.cache.has(roleId));
}

function rangeCount(kind: ReportKind, since: string): number {
  return countShotsInRange(kind, since, null);
}

export async function registerSummaryCommand(guild: Guild): Promise<void> {
  const data = new SlashCommandBuilder()
    .setName("сводка")
    .setDescription("Сводка по всем видам еженедельной отчётности");
  const commands = await guild.commands.fetch();
  const existing = commands.find((command) => command.name === "сводка");
  if (existing) await existing.edit(data);
  else await guild.commands.create(data);
}

export async function handleSummaryCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild || interaction.guildId !== settings().guildId) {
    await interaction.reply({ components: [containerOf(text("Сводка доступна только на сервере."))], flags: EPHEMERAL_V2 });
    return;
  }
  const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  if (!member || !isCommandLead(member)) {
    await interaction.reply({ components: [containerOf(text("Сводку смотрят командир и заместители ВС РФ."))], flags: EPHEMERAL_V2 });
    return;
  }
  const day = iso(mskStartOfDay());
  const week = iso(mskStartOfWeek());
  const month = iso(mskStartOfMonth());
  const total = { day: 0, week: 0, month: 0, total: 0 };
  const rows = REPORT_KINDS.map((kind) => {
    const row = {
      day: rangeCount(kind, day),
      week: rangeCount(kind, week),
      month: rangeCount(kind, month),
      total: rangeCount(kind, "1970-01-01T00:00:00+00:00"),
    };
    if (kind !== "post") {
      total.day += row.day;
      total.week += row.week;
      total.month += row.month;
      total.total += row.total;
    }
    const label = kind === "post" ? "Посты (баллы)" : kindTitle(kind);
    return `**${label}** · день ${row.day} · неделя ${row.week} · месяц ${row.month} · всего ${row.total}`;
  });
  rows.push(`**Всего отчётов** · день ${total.day} · неделя ${total.week} · месяц ${total.month} · всего ${total.total}`);
  await interaction.reply({
    components: [containerOf(text("# Сводка"), text(rows.join("\n")))],
    flags: EPHEMERAL_V2,
  });
}

export async function postWeeklySummary(client: Client<true>): Promise<void> {
  if (posting) return;
  const weekStart = weekCloseWindow();
  if (!weekStart) return;
  const key = iso(weekStart);
  if (weekSummaryPosted(key)) return;
  const guild = client.guilds.cache.get(settings().guildId);
  if (!guild) return;
  posting = true;
  try {
    const until = iso(new Date(weekStart.getTime() + 7 * 24 * 60 * 60 * 1000));
    const vvk = countShotsInRange("vvk", key, until);
    const supplies = countShotsInRange("supply", key, until);
    const number = nextReportWeekNumber();
    const config = settings();
    const channelIds: Record<ReportKind, string> = {
      vvk: config.vvkReportChannelId,
      supply: config.supplyReportChannelId,
      ...config.extraReportChannelIds,
    };
    let complete = true;
    for (const kind of REPORT_KINDS) {
      const channelId = channelIds[kind];
      if (!channelId || weekChannelPosted(key, channelId)) continue;
      const channel = await resolveTextChannel(guild, channelId);
      if (!channel) {
        logger.warn(`Канал итога недели не найден: ${channelId}`);
        complete = false;
        continue;
      }
      const count = countShotsInRange(kind, key, until);
      const label = kind === "post" ? "Баллы за неделю" : "Общий счёт за неделю";
      const nonce = createHash("sha256").update(`${key}:${channelId}`).digest("hex").slice(0, 24);
      try {
        await channel.send({
          components: [containerOf(text(`# Отчётность · ${kindTitle(kind)}`), text(`**${label}** · ${count}\n-# Новая неделя № ${number}`))],
          flags: V2_FLAG,
          allowedMentions: { parse: [] },
          nonce,
          enforceNonce: true,
        });
        saveWeekChannel(key, channelId);
      } catch (error) {
        complete = false;
        logger.exception(`Не удалось отправить итог недели в ${channelId}`, error);
      }
    }
    if (!complete) return;
    if (!saveWeekSummary(key, number, vvk, supplies)) {
      logger.warn("Итог недели отправился повторно, запись уже была");
    }
    logger.info(`ИТОГ НЕДЕЛИ | #${number} | ввк ${vvk} | поставки ${supplies}`);
  } catch (error) {
    logger.exception("Не удалось отправить итог недели", error);
  } finally {
    posting = false;
  }
}
