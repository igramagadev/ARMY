import { securityEvent } from "../utils/logger.js";
import { ButtonStyle, ComponentType, ContainerBuilder, type GuildMember } from "discord.js";
import { ACCENT, settings } from "../config/settings.js";
import { tryLock } from "../utils/guard.js";
import { parsePassStamp } from "../utils/passes.js";
import { blacklistBlockMessage, sanitizeUserText } from "../utils/personnel.js";
import { isSenior, resolveTextChannel } from "../utils/roles.js";
import { actionRow, button, containerOf, line, modalOf, text, V2_FLAG } from "../utils/ui.js";
import { deferV2, modalValue, replyText, type AppInteraction } from "./interact.js";

const TYPES = ["ОБ-7", "РЛС", "ВС"];
const PRIORITIES = ["Основная", "Дополнительная"];
const STATUS = {
  declined: { label: "Отказано", style: ButtonStyle.Danger },
  delivered: { label: "Доехало", style: ButtonStyle.Success },
  missed: { label: "Не довезли", style: ButtonStyle.Danger },
  waiting: { label: "Ожидание", style: ButtonStyle.Secondary },
} as const;

const STATUS_LABEL = "**Статус**";
type Status = keyof typeof STATUS;

function statusText(status: Status, updatedBy?: string) {
  const { label } = STATUS[status];
  return text(`${STATUS_LABEL} · ${label}${updatedBy ? `\\n**Отметил** · <@${updatedBy}>` : ""}`);
}

function statusButtons() {
  return actionRow(...(Object.keys(STATUS) as Status[]).map((key) => {
    const { label, style } = STATUS[key];
    return button(`supply_request:status:${key}`, label, style);
  }));
}

function requestCard(input: {
  authorId: string;
  supplierRoleId: string;
  destination: string;
  type: string;
  date: string;
  priority: string;
}) {
  const { authorId, supplierRoleId, destination, type, date, priority } = input;
  return containerOf(
    text("# Запрос поставки"),
    text([
      `**Куда** · ${destination}`,
      `**Вид поставки** · ${type}`,
      `**Дата и время (МСК)** · ${date}`,
      `**Приоритет** · ${priority}`,
      `**Поставщики** · <@&${supplierRoleId}>`,
      `**Заявитель** · <@${authorId}>`,
    ].join("\n")),
    line(),
    statusText("waiting"),
    statusButtons(),
  );
}

function canUpdateStatus(member: GuildMember): boolean {
  const config = settings();
  return isSenior(member) || [
    config.commandChiefRoleId,
    ...config.commandDeputyRoleIds,
    ...config.supplyRequestManagerRoleIds,
  ].some((id) => id && member.roles.cache.has(id));
}

async function submitRequest(interaction: AppInteraction): Promise<void> {
  const config = settings();
  if (!interaction.inCachedGuild() || interaction.channelId !== config.supplyRequestPanelId) return;
  if (interaction.isModalSubmit()) await deferV2(interaction);
  const blocked = blacklistBlockMessage(interaction.user.id);
  if (blocked) return replyText(interaction, blocked);
  if (!config.supplyRequestChannelId) return replyText(interaction, "Канал запросов не настроен.");
  const supplierRoleId = config.supplyRequestMentionRoleId;
  if (!interaction.guild.roles.cache.has(supplierRoleId)) {
    return replyText(interaction, "Роль поставщика не настроена. Сообщите администрации.");
  }

  if (interaction.isButton()) {
    await interaction.showModal(modalOf("supply_request:submit", "Запрос поставки", [
      { customId: "destination", label: "Куда поставку", maxLength: 180 },
      { customId: "type", label: "Какую поставку заказываете", choices: TYPES },
      { customId: "date", label: "Число и время по Москве", placeholder: "10.12.2026 21:00", maxLength: 16 },
      { customId: "priority", label: "Основная или дополнительная", choices: PRIORITIES },
    ]));
    return;
  }
  if (!interaction.isModalSubmit()) return;

  const destination = sanitizeUserText(modalValue(interaction, "destination")).trim();
  const type = modalValue(interaction, "type");
  const date = modalValue(interaction, "date").trim();
  const priority = modalValue(interaction, "priority");
  if (!destination || !TYPES.includes(type) || !PRIORITIES.includes(priority)) {
    return replyText(interaction, "Укажите место и выберите вид и приоритет поставки.");
  }
  if (!parsePassStamp(date)) return replyText(interaction, "Укажите дату и время в формате ДД.ММ.ГГГГ ЧЧ:ММ.");
  const channel = await resolveTextChannel(interaction.guild, config.supplyRequestChannelId);
  if (!channel) return replyText(interaction, "Канал запросов недоступен. Сообщите администрации.");

  const posted = await channel.send({
    components: [requestCard({ authorId: interaction.user.id, supplierRoleId, destination, type, date, priority })],
    flags: V2_FLAG,
    allowedMentions: { roles: [supplierRoleId] },
    nonce: interaction.id,
    enforceNonce: true,
  });
  await replyText(interaction, `[Запрос отправлен](${posted.url}) · Ожидание`);
}

async function updateStatus(interaction: AppInteraction, status: Status): Promise<void> {
  if (!interaction.isButton() || !interaction.inCachedGuild()
    || interaction.channelId !== settings().supplyRequestChannelId
    || interaction.message.author.id !== interaction.client.user.id) return;
  if (!canUpdateStatus(interaction.member)) return replyText(interaction, "Статус могут менять поставщики и командование.");
  await interaction.deferUpdate();
  const unlock = await tryLock(`supply_request:${interaction.message.id}`, 2000);
  if (!unlock) return replyText(interaction, "Карточка обновляется. Повторите нажатие.");
  try {
    const original = interaction.message.components.find((component) => component.type === ComponentType.Container);
    if (!original) return replyText(interaction, "Карточка запроса не найдена.");
    const card = new ContainerBuilder(original.toJSON()).setAccentColor(ACCENT);
    const index = card.components.findIndex((component) => {
      const data = component.toJSON();
      return data.type === ComponentType.TextDisplay && data.content.startsWith(STATUS_LABEL);
    });
    if (index < 0) return replyText(interaction, "В карточке нет строки статуса.");
    card.spliceComponents(index, 1, statusText(status, interaction.user.id));
    const row = card.components.findIndex(component => component.toJSON().type === ComponentType.ActionRow);
    if (row >= 0) card.spliceComponents(row, 1, statusButtons());
    await interaction.editReply({ components: [card], allowedMentions: { parse: [] } });
    securityEvent("supply_status",{actor:interaction.user.id, message:interaction.message.id, status});
  } finally {
    unlock();
  }
}

export async function handleSupplyRequestInteraction(interaction: AppInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith("supply_request:")) return false;
  const [, action, status] = interaction.customId.split(":");
  if (action === "open" && interaction.isButton() || action === "submit" && interaction.isModalSubmit()) {
    await submitRequest(interaction);
  } else if (action === "status" && Object.hasOwn(STATUS, status)) {
    await updateStatus(interaction, status as Status);
  }
  return true;
}
