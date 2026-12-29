import {
  ButtonStyle,
  ChannelType,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  Message,
  type MessageCreateOptions,
  ThreadAutoArchiveDuration,
  type Guild,
  type GuildMember,
  type MessageMentionOptions,
} from "discord.js";
import { settings } from "../config/settings.js";
import {
  addQuestion,
  claimQuestion,
  deleteQuestion,
  setQuestionMessage,
  closeQuestion,
  getActiveQuestion,
  getQuestionById,
  getQuestionByMessageId,
  getQuestionByThreadId,
  getUser,
  type QuestionRecord,
} from "../database/db.js";
import { tryLock, checkCooldown } from "../utils/guard.js";
import { createLogger } from "../utils/logger.js";
import { plainName, sanitizeUserText } from "../utils/personnel.js";
import { memberRankName, resolveTextChannel, userTag } from "../utils/roles.js";
import { actionRow, button, containerOf, EPHEMERAL_V2, spread, text, v2, V2_FLAG, type ContainerPart } from "../utils/ui.js";
import { deferV2, replyText, replyV2, type AppInteraction } from "./interact.js";

const logger = createLogger("bot.questions");

type QuestionKind = "command";

const KIND_LABEL: Record<QuestionKind, string> = {
  command: "Командованию ВС РФ",
};

const KIND_WAIT: Record<QuestionKind, string> = {
  command: "Ожидает Командования ВС РФ",
};

function asKind(_value: string): QuestionKind {
  return "command";
}

function unique(ids: string[]): string[] {
  return [...new Set(ids.filter(Boolean))];
}

function audienceRoleIds(_kind: QuestionKind): string[] {
  return unique([settings().commandChiefRoleId, ...settings().commandDeputyRoleIds]);
}

function pingRoleIds(kind: QuestionKind): string[] {
  return audienceRoleIds(kind);
}

function pingMentions(kind: QuestionKind): MessageMentionOptions {
  const roles = pingRoleIds(kind);
  return roles.length ? { parse: [], roles } : { parse: [] };
}

function leadershipRoleIds(): string[] {
  return unique([
    settings().commandChiefRoleId,
    ...settings().commandDeputyRoleIds,
  ]);
}

function hasAnyRole(member: GuildMember, roleIds: string[]): boolean {
  return roleIds.some((roleId) => member.roles.cache.has(roleId));
}

function canAnswer(member: GuildMember, _kind: QuestionKind): boolean {
  return hasAnyRole(member, leadershipRoleIds());
}

function refusal(_kind: QuestionKind): string {
  return "Этот вопрос может взять только командир или заместитель ВС РФ.";
}

function positionOf(member: GuildMember): string {
  for (const [name, roleId] of Object.entries(settings().positionRoleIds)) {
    if (roleId && member.roles.cache.has(roleId)) return name;
  }
  return "Не указана";
}

function componentMessage(container: ReturnType<typeof containerOf>, mentions?: MessageMentionOptions): MessageCreateOptions {
  return {
    components: [container],
    flags: V2_FLAG,
    allowedMentions: mentions ?? { parse: [] },
  };
}

function spoken(who: string, body: string) {
  return containerOf(text(`**${who}**`), text(body));
}

function messageBody(message: Message): string {
  const written = sanitizeUserText(message.content).slice(0, 1500);
  const files = [...message.attachments.values()].slice(0, 4).map((file) => file.url);
  return [written, ...files].filter(Boolean).join("\n").slice(0, 1800);
}

function questionCard(ticket: QuestionRecord, statusLine: string, withTake: boolean): ReturnType<typeof containerOf> {
  const kind = asKind(ticket.kind);
  const pings = pingRoleIds(kind).map((roleId) => `<@&${roleId}>`).join(" ");
  const parts: ContainerPart[] = [];
  if (pings) parts.push(text(pings));
  parts.push(
    text(ticket.id ? `# Новый вопрос #${ticket.id}` : "# Новый вопрос"),
    text(`**Кому:** ${KIND_LABEL[kind]}`),
    text(`**Автор:** <@${ticket.userId}>`),
    text(ticket.question),
    text(`**Статус:** ${statusLine}`),
  );
  if (withTake) parts.push(actionRow(button("question:take", "Взять тикет", ButtonStyle.Primary)));
  return containerOf(...parts);
}

export async function registerQuestionCommand(guild: Guild): Promise<void> {
  const data = new SlashCommandBuilder()
    .setName("вопрос")
    .setDescription("Задать вопрос Командованию ВС РФ")
    .addStringOption((option) => option.setName("текст").setDescription("Текст вопроса").setRequired(true).setMaxLength(1000));
  const commands = await guild.commands.fetch();
  const existing = commands.find((command) => command.name === "вопрос");
  if (existing) await existing.edit(data);
  else await guild.commands.create(data);
}

export async function handleQuestionCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild || interaction.guildId !== settings().guildId) {
    await interaction.reply({ components: [v2("Вопрос можно задать только на сервере.")], flags: EPHEMERAL_V2 });
    return;
  }
  const wait = checkCooldown(interaction.user.id, "question", settings().buttonCooldownSeconds);
  if (wait != null) {
    await interaction.reply({ components: [v2(`Подождите ${wait.toFixed(1)} сек. перед повторным вопросом.`)], flags: EPHEMERAL_V2 });
    return;
  }
  if (!settings().questionChannelId) {
    await interaction.reply({ components: [v2("Канал вопросов не настроен (QUESTION_CHANNEL_ID).")], flags: EPHEMERAL_V2 });
    return;
  }
  const active = getActiveQuestion(interaction.user.id);
  if (active) {
    await interaction.reply({ components: [v2("У вас уже есть открытый вопрос. Дождитесь ответа или закрытия.")], flags: EPHEMERAL_V2 });
    return;
  }
  const kind: QuestionKind = "command";
  if (pingRoleIds(kind).length === 0) {
    await interaction.reply({
      components: [v2("Роли Командования ВС РФ не заданы (COMMAND_CHIEF_ROLE_ID и COMMAND_DEPUTY_ROLE_ID).")],
      flags: EPHEMERAL_V2,
    });
    return;
  }
  const question = sanitizeUserText(interaction.options.getString("текст", true)).slice(0, 1000);
  if (!question) {
    await interaction.reply({ components: [v2("Напишите текст вопроса.")], flags: EPHEMERAL_V2 });
    return;
  }
  await interaction.deferReply({ flags: EPHEMERAL_V2 });
  const channel = await resolveTextChannel(interaction.guild, settings().questionChannelId);
  if (!channel || channel.type === ChannelType.GuildVoice) {
    await interaction.editReply({ components: [v2("Канал вопросов не найден.")], flags: EPHEMERAL_V2 });
    return;
  }
  const id = addQuestion({ userId: interaction.user.id, question, kind, channelId: channel.id });
  if (!id) {
    await interaction.editReply({ components: [v2("Вопрос не сохранился. Сообщите администратору.")], flags: EPHEMERAL_V2 });
    return;
  }
  const draft: QuestionRecord = {
    id,
    userId: interaction.user.id,
    question,
    kind,
    status: "open",
    messageId: "",
    channelId: channel.id,
    threadId: "",
    claimedBy: "",
    createdAt: "",
  };
  let message: Message;
  try {
    message = await channel.send({
      components: [questionCard(draft, KIND_WAIT[kind], true)],
      flags: V2_FLAG,
      allowedMentions: pingMentions(kind),
    });
  } catch (error) {
    deleteQuestion(id);
    logger.exception("Не удалось отправить вопрос", error);
    await interaction.editReply({ components: [v2("Вопрос не отправился. Сообщите администратору.")], flags: EPHEMERAL_V2 });
    return;
  }
  if (!setQuestionMessage(id, message.id)) {
    deleteQuestion(id);
    await message.delete().catch(() => undefined);
    await interaction.editReply({ components: [v2("Вопрос не сохранился. Сообщите администратору.")], flags: EPHEMERAL_V2 });
    return;
  }
  logger.info(`ВОПРОС | #${id} | ${userTag(interaction.user)} (${interaction.user.id})`);
  await interaction.editReply({ components: [v2(`Вопрос отправлен. Номер: #${id}`)], flags: EPHEMERAL_V2 });
}

export async function handleQuestionInteraction(interaction: AppInteraction): Promise<boolean> {
  const id = interaction.customId;
  const known = id === "question:take" || id === "question:close" || id === "question:info" || id.startsWith("question:author_close:");
  if (!known) return false;
  if (id === "question:take" && interaction.isButton()) {
    await takeTicket(interaction);
    return true;
  }
  if (id === "question:close" && interaction.isButton()) {
    await closeTicket(interaction);
    return true;
  }
  if (id.startsWith("question:author_close:") && interaction.isButton()) {
    await closeOwnTicket(interaction);
    return true;
  }
  if (id === "question:info" && interaction.isButton()) {
    await showInfo(interaction);
    return true;
  }
  return true;
}

async function takeTicket(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.guild || !interaction.message || !interaction.channel) return;
  const ticket = getQuestionByMessageId(interaction.message.id);
  const kind = asKind(ticket?.kind ?? "");
  const actor = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  if (!actor || !canAnswer(actor, kind)) {
    await replyText(interaction, refusal(kind));
    return;
  }
  if (ticket && actor.id === ticket.userId) {
    await replyText(interaction, "Нельзя взять собственный вопрос.");
    return;
  }
  const unlock = await tryLock(`question:${interaction.message.id}`, 50);
  if (!unlock) {
    await replyText(interaction, "Этот вопрос уже разбирают.");
    return;
  }
  try {
    await deferV2(interaction);
    const current = getQuestionByMessageId(interaction.message.id);
    if (!current || current.status !== "open") {
      await interaction.editReply({ components: [v2("Этот вопрос уже взят или закрыт.")], flags: EPHEMERAL_V2 });
      return;
    }
    if (!("startThread" in interaction.message) || typeof interaction.message.startThread !== "function") {
      await interaction.editReply({ components: [v2("Ветку можно открыть только под сообщением в текстовом канале.")], flags: EPHEMERAL_V2 });
      return;
    }
    const thread = await interaction.message.startThread({
      name: `Вопрос ${current.id}`.slice(0, 100),
      autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
      reason: `Вопрос #${current.id}`,
    }).catch((error: unknown) => {
      logger.exception(`Не удалось открыть ветку вопроса #${current.id}`, error);
      return null;
    });
    if (!thread) {
      await interaction.editReply({ components: [v2("Не удалось открыть ветку. Проверьте право бота создавать ветки.")], flags: EPHEMERAL_V2 });
      return;
    }
    const claimed = claimQuestion(interaction.message.id, actor.id, thread.id);
    if (!claimed) {
      await thread.delete("Вопрос уже взят").catch(() => undefined);
      await interaction.editReply({ components: [v2("Этот вопрос уже взят.")], flags: EPHEMERAL_V2 });
      return;
    }
    await thread.send(componentMessage(containerOf(
      text(`# Вопрос #${claimed.id}`),
      text(`**Кому:** ${KIND_LABEL[asKind(claimed.kind)]}`),
      text(`**Ведёт:** ${actor.toString()}`),
      text(claimed.question),
      text("Пишите в этой ветке. Сообщения уйдут автору в личку, его ответы появятся здесь."),
      actionRow(
        button("question:close", "Закрыть тикет", ButtonStyle.Danger),
        button("question:info", "Информация", ButtonStyle.Secondary),
      ),
    ), { parse: ["users"] }));
    await interaction.message.edit({
      components: [questionCard(claimed, `В работе · ${actor.displayName}`, false)],
      flags: V2_FLAG,
      allowedMentions: { parse: [] },
    });
    const author = await interaction.client.users.fetch(claimed.userId).catch(() => null);
    const delivered = author
      ? await author.send(componentMessage(containerOf(
        text(`# Вопрос #${claimed.id}`),
        text(`**Взял:** ${actor.displayName}`),
        text(`**Кому:** ${KIND_LABEL[asKind(claimed.kind)]}`),
        text(claimed.question),
        text("Пишите ответ сюда обычным сообщением. Его увидят в ветке."),
        actionRow(button(`question:author_close:${claimed.id}`, "Закрыть вопрос", ButtonStyle.Danger)),
      ))).then(() => true).catch(() => false)
      : false;
    if (!delivered) {
      await thread.send(componentMessage(v2("Личка автора закрыта. Он не увидит ответы, пока не откроет личные сообщения."))).catch(() => undefined);
    }
    await interaction.editReply({
      components: [v2(delivered ? `Вы взяли вопрос #${claimed.id}. Пишите в ветке.` : `Вы взяли вопрос #${claimed.id}, но личка автора закрыта.`)],
      flags: EPHEMERAL_V2,
    });
  } finally {
    unlock();
  }
}

async function closeTicket(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.guild || !interaction.channel?.isThread()) return;
  const ticket = getQuestionByThreadId(interaction.channel.id);
  if (!ticket || ticket.status !== "claimed") {
    await replyText(interaction, "Этот вопрос уже закрыт.");
    return;
  }
  const actor = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  if (!actor || !canAnswer(actor, asKind(ticket.kind))) {
    await replyText(interaction, refusal(asKind(ticket.kind)));
    return;
  }
  await deferV2(interaction);
  const closed = await settleQuestion(interaction.client, ticket, actor.displayName);
  if (!closed) {
    await interaction.editReply({ components: [v2("Не удалось закрыть вопрос.")], flags: EPHEMERAL_V2 });
    return;
  }
  await interaction.editReply({ components: [v2(`Вопрос #${ticket.id} закрыт.`)], flags: EPHEMERAL_V2 });
}

async function closeOwnTicket(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton()) return;
  const id = Number(interaction.customId.split(":")[2] ?? "");
  const ticket = getQuestionById(id);
  if (!ticket || ticket.userId !== interaction.user.id) {
    await replyText(interaction, "Этот вопрос вам не принадлежит.");
    return;
  }
  if (ticket.status === "closed") {
    await replyText(interaction, "Этот вопрос уже закрыт.");
    return;
  }
  await deferV2(interaction);
  const closed = await settleQuestion(interaction.client, ticket, "автор");
  await interaction.editReply({
    components: [v2(closed ? `Вопрос #${ticket.id} закрыт.` : "Не удалось закрыть вопрос.")],
    flags: EPHEMERAL_V2,
  });
}

async function settleQuestion(client: AppInteraction["client"], ticket: QuestionRecord, closedBy: string): Promise<boolean> {
  if (!closeQuestion(ticket.id)) return false;
  const guild = client.guilds.cache.get(settings().guildId) ?? await client.guilds.fetch(settings().guildId).catch(() => null);
  if (guild) {
    const parent = await resolveTextChannel(guild, ticket.channelId);
    const source = parent ? await parent.messages.fetch(ticket.messageId).catch(() => null) : null;
    if (source) {
      await source.edit({ ...componentMessage(questionCard({ ...ticket, status: "closed" }, `Закрыт · ${closedBy}`, false)), flags: V2_FLAG }).catch((error: unknown) => {
        logger.exception("Не удалось обновить карточку вопроса", error);
      });
    }
    const thread = ticket.threadId ? await guild.channels.fetch(ticket.threadId).catch(() => null) : null;
    if (thread?.isThread()) {
      if (thread.archived) await thread.setArchived(false).catch(() => undefined);
      await thread.send(componentMessage(v2(`Вопрос закрыл ${closedBy}.`))).catch(() => undefined);
      await thread.setLocked(true).catch(() => undefined);
      await thread.setArchived(true).catch(() => undefined);
    }
  }
  if (closedBy !== "автор") {
    const author = await client.users.fetch(ticket.userId).catch(() => null);
    if (author) {
      await author.send(componentMessage(v2(`Вопрос #${ticket.id} закрыт. Новый можно задать командой /вопрос.`))).catch(() => undefined);
    }
  }
  return true;
}

async function showInfo(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.guild || !interaction.channel?.isThread()) return;
  const ticket = getQuestionByThreadId(interaction.channel.id);
  if (!ticket) {
    await replyText(interaction, "Вопрос не найден.");
    return;
  }
  const actor = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  if (!actor || !canAnswer(actor, asKind(ticket.kind))) {
    await replyText(interaction, refusal(asKind(ticket.kind)));
    return;
  }
  const stored = getUser(ticket.userId);
  const member = await interaction.guild.members.fetch(ticket.userId).catch(() => null);
  const nick = stored?.nickname && stored.nickname !== "Не указан"
    ? stored.nickname
    : (member ? plainName(member.displayName) : "Не указан");
  const rank = (member ? memberRankName(member, interaction.guild) : null) || stored?.rank || "Не указано";
  const position = member ? positionOf(member) : "Не указана";
  await replyV2(interaction, containerOf(
    text(`# Вопрос #${ticket.id}`),
    ...spread([
      ["Ник", nick],
      ["Static ID", stored?.staticId || "Не указан"],
      ["Должность", position],
      ["Звание", rank],
      ["Кому", KIND_LABEL[asKind(ticket.kind)]],
    ]),
  ));
}

export async function relayQuestionMessage(message: Message): Promise<void> {
  if (message.author.bot) return;
  if (!message.guild) {
    await relayFromDm(message);
    return;
  }
  if (message.guild.id !== settings().guildId || !message.channel.isThread()) return;
  const ticket = getQuestionByThreadId(message.channel.id);
  if (!ticket || ticket.status !== "claimed" || message.author.id === ticket.userId) return;
  const member = message.member ?? await message.guild.members.fetch(message.author.id).catch(() => null);
  if (!member || !canAnswer(member, asKind(ticket.kind))) return;
  const body = messageBody(message);
  if (!body) return;
  const author = await message.client.users.fetch(ticket.userId).catch(() => null);
  const name = member.displayName || message.author.username;
  const delivered = author
    ? await author.send(componentMessage(spoken(name, body))).then(() => true).catch(() => false)
    : false;
  if (!delivered) {
    await message.channel.send(componentMessage(v2("Личка автора закрыта, сообщение не дошло."))).catch(() => undefined);
  }
}

async function relayFromDm(message: Message): Promise<void> {
  const ticket = getActiveQuestion(message.author.id);
  if (!ticket) return;
  if (ticket.status !== "claimed" || !ticket.threadId) {
    await message.reply(componentMessage(v2("Вопрос ещё никто не взял."))).catch(() => undefined);
    return;
  }
  const body = messageBody(message);
  if (!body) {
    await message.reply(componentMessage(v2("Можно отправить текст или вложение."))).catch(() => undefined);
    return;
  }
  const guild = message.client.guilds.cache.get(settings().guildId);
  const thread = guild ? await guild.channels.fetch(ticket.threadId).catch(() => null) : null;
  if (!thread || !thread.isThread()) {
    await message.reply(componentMessage(v2("Ветка вопроса недоступна."))).catch(() => undefined);
    return;
  }
  if (thread.archived) {
    const opened = await thread.setArchived(false).then(() => true).catch(() => false);
    if (!opened) {
      await message.reply(componentMessage(v2("Ветка вопроса закрыта архивом, сообщение не передано."))).catch(() => undefined);
      return;
    }
  }
  await thread.send(componentMessage(spoken("Автор", body))).catch(async () => {
    await message.reply(componentMessage(v2("Не удалось передать сообщение в ветку."))).catch(() => undefined);
  });
}
