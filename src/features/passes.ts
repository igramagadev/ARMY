import {
  Attachment,
  ButtonStyle,
  FileBuilder,
  GuildMember,
  MediaGalleryBuilder,
  TextInputStyle,
  User,
  type ContainerBuilder,
  type Message,
} from "discord.js";
import { settings } from "../config/settings.js";
import {
  addPass,
  claimPass,
  getPassByMessageId,
  setPassApprovedMessage,
  updatePassStatus,
} from "../database/db.js";
import { tryLock, checkCooldown } from "../utils/guard.js";
import { createLogger } from "../utils/logger.js";
import { blacklistBlockMessage, getCachedVal, intakeLimitMessage, sanitizeUserText, setCachedVal } from "../utils/personnel.js";
import { parsePassStamp, permitLines } from "../utils/passes.js";
import { getStaffTitle, isLeader, isSenior, resolveTextChannel, sendDm, userTag } from "../utils/roles.js";
import {
  actionRow,
  brief,
  button,
  containerOf,
  line,
  modalOf,
  profileSection,
  spotlight,
  text,
  V2_FLAG,
  type ContainerPart,
} from "../utils/ui.js";
import { actorOf, deferV2, inChannel, modalValue, replyText, showModal, type AppInteraction } from "./interact.js";

const logger = createLogger("bot.passes");
const MAX_COPY_BYTES = 8_000_000;

function keepAttached(message: Message): Array<{ id: string }> | undefined {
  const files = [...message.attachments.values()].map((file) => ({ id: file.id }));
  return files.length ? files : undefined;
}

function oneLine(value: string, max: number): string {
  return sanitizeUserText(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function leadershipRoleIds(): string[] {
  return [...new Set([settings().commandChiefRoleId, ...settings().commandDeputyRoleIds].filter(Boolean))];
}

function canReviewPass(member: GuildMember): boolean {
  if (isLeader(member.id)) return true;

  const roles = leadershipRoleIds();
  if (roles.length === 0) return isSenior(member);
  return roles.some((roleId) => member.roles.cache.has(roleId));
}

function joinedLine(user: GuildMember | User): string {
  const joined = "joinedAt" in user ? user.joinedAt : null;
  if (!joined) return "Неизвестно";
  const stamp = Math.floor(joined.getTime() / 1000);
  return `<t:${stamp}:f> (<t:${stamp}:R>)`;
}

function copyBlock(copyName: string): ContainerPart | null {
  if (!copyName) return null;
  const url = `attachment://${copyName}`;
  if (copyName.endsWith(".pdf")) return new FileBuilder().setURL(url);
  return new MediaGalleryBuilder().addItems((item) => item.setURL(url).setDescription("Ксерокопия удостоверения"));
}

function passCard(
  passId: number | string,
  user: GuildMember | User,
  identity: string,
  purpose: string,
  starts: string,
  ends: string,
  copyName: string,
  statusText: string,
  withActions: boolean,
  ping: boolean,
): ContainerBuilder {
  const title = passId ? `# Запрос допуска #${passId}` : "# Запрос допуска";
  const roles = ping ? leadershipRoleIds() : [];
  const parts: ContainerPart[] = [];
  if (roles.length) parts.push(text(roles.map((roleId) => `<@&${roleId}>`).join(" ")));
  parts.push(
    text(title),
    profileSection(`${user.toString()}\n\`${user.id}\` · ${joinedLine(user)}`, user.displayAvatarURL({ size: 256 })),
    line(),
    spotlight([
      ["Личность", identity],
      ["Цель", purpose],
      ["Промежуток", `с ${starts} по ${ends}`],
    ]),
  );
  const copy = copyBlock(copyName);
  if (copy) parts.push(line(), text("**Ксерокопия**"), copy);
  parts.push(line(), text(`**Статус:** ${sanitizeUserText(statusText)}`));
  if (withActions) {
    parts.push(actionRow(
      button("pass:approve", "Одобрить", ButtonStyle.Success),
      button("pass:reject", "Отклонить", ButtonStyle.Danger),
    ));
  }
  return containerOf(...parts);
}

function approvedPass(identity: string, purpose: string, starts: string, ends: string): ContainerBuilder {
  const [head, body] = permitLines(identity, purpose, starts, ends);
  return containerOf(text(head), text(body));
}

function copyExtension(file: Attachment): string | null {
  const type = (file.contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const name = file.name.toLowerCase();
  if (type === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  if (type === "image/png" || name.endsWith(".png")) return "png";
  if (type === "image/webp" || name.endsWith(".webp")) return "webp";
  if (type === "image/gif" || name.endsWith(".gif")) return "gif";
  if (type === "image/jpeg" || name.endsWith(".jpg") || name.endsWith(".jpeg")) return "jpg";
  return null;
}

async function readCopy(file: Attachment): Promise<{ bytes: Buffer; name: string } | string> {
  const extension = copyExtension(file);
  if (!extension) return "Нужна ксерокопия: изображение или PDF.";
  if (file.size <= 0 || file.size > MAX_COPY_BYTES) return "Файл пустой или больше 8 МБ.";
  let response: Response;
  try {
    response = await fetch(file.url, { signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    logger.exception("Не удалось скачать ксерокопию", error);
    return "Ксерокопию не удалось загрузить. Повторите отправку.";
  }
  if (!response.ok) return "Ксерокопию не удалось загрузить. Повторите отправку.";
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_COPY_BYTES) return "Файл пустой или больше 8 МБ.";
  return { bytes, name: `udostoverenie.${extension}` };
}

function uploadedCopy(interaction: AppInteraction): Attachment | null {
  if (!interaction.isModalSubmit()) return null;
  try {
    return interaction.fields.getUploadedFiles("copy", true).first() ?? null;
  } catch {
    return null;
  }
}

async function onSubmit(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton()) return;
  if (interaction.channelId !== settings().services.pass) {
    await replyText(interaction, "Запрос можно подать только через панель в канале допусков.");
    return;
  }
  const wait = checkCooldown(interaction.user.id, "panel:pass", settings().buttonCooldownSeconds);
  if (wait != null) {
    await replyText(interaction, `Подождите ${wait.toFixed(1)} сек. перед повторным нажатием.`);
    return;
  }
  const blocked = blacklistBlockMessage(interaction.user.id);
  if (blocked) {
    await replyText(interaction, blocked);
    return;
  }
  if (!settings().passRequestChannelId || !settings().passApprovedChannelId) {
    await replyText(interaction, "Каналы допусков не настроены. Сообщите администратору.");
    return;
  }
  const limited = intakeLimitMessage("pass", interaction.user.id);
  if (limited) {
    await replyText(interaction, limited);
    return;
  }
  const userId = interaction.user.id;
  await showModal(interaction, modalOf("modal:pass", "Запрос допуска", [
    {
      customId: "identity",
      label: "Имя Фамилия | Номер паспорта",
      description: "Если личность скрыта законом о гос. тайне — жетон",
      required: true,
      maxLength: 80,
      placeholder: "Иван Иванов | 4510 123456",
      value: getCachedVal(userId, "PassModal", "identity"),
    },
    {
      customId: "copy",
      label: "Ксерокопия удостоверения",
      description: "Если личность скрыта законом о гос. тайне — фото жетона",
      required: true,
      upload: true,
      fileTypes: ["image", ".pdf", ".jpg"],
    },
    {
      customId: "purpose",
      label: "Цель прибытия",
      required: true,
      maxLength: 200,
      style: TextInputStyle.Paragraph,
      placeholder: "Единоразовый въезд на территорию ВС РФ",
      value: getCachedVal(userId, "PassModal", "purpose"),
    },
    {
      customId: "starts",
      label: "Начало пропуска",
      required: true,
      maxLength: 16,
      placeholder: "30.11.2026 21:00",
      value: getCachedVal(userId, "PassModal", "starts"),
    },
    {
      customId: "ends",
      label: "Окончание пропуска",
      required: true,
      maxLength: 16,
      placeholder: "30.11.2026 21:30",
      value: getCachedVal(userId, "PassModal", "ends"),
    },
  ]));
}

async function onPassModal(interaction: AppInteraction): Promise<void> {
  if (interaction.channelId !== settings().services.pass) return;
  if (!interaction.isModalSubmit() || !interaction.guild) return;
  await deferV2(interaction);
  const member = await actorOf(interaction);
  if (!member) return;
  const blocked = blacklistBlockMessage(member.id);
  if (blocked) {
    await replyText(interaction, blocked);
    return;
  }
  const limited = intakeLimitMessage("pass", member.id);
  if (limited) {
    await replyText(interaction, limited);
    return;
  }
  const identity = oneLine(modalValue(interaction, "identity"), 80);
  const purpose = oneLine(modalValue(interaction, "purpose"), 200);
  const starts = modalValue(interaction, "starts").trim();
  const ends = modalValue(interaction, "ends").trim();
  if (!identity) {
    await replyText(interaction, "Укажите имя и фамилию с номером паспорта или жетон.");
    return;
  }
  if (!purpose) {
    await replyText(interaction, "Укажите цель прибытия.");
    return;
  }
  const startAt = parsePassStamp(starts);
  const endAt = parsePassStamp(ends);
  if (!startAt || !endAt) {
    await replyText(interaction, "Время укажите как 30.11.2026 21:00 и 30.11.2026 21:30.");
    return;
  }
  if (endAt.getTime() <= startAt.getTime()) {
    await replyText(interaction, "Окончание пропуска должно быть позже начала.");
    return;
  }
  setCachedVal(member.id, "PassModal", "identity", identity);
  setCachedVal(member.id, "PassModal", "purpose", purpose);
  setCachedVal(member.id, "PassModal", "starts", starts);
  setCachedVal(member.id, "PassModal", "ends", ends);
  const file = uploadedCopy(interaction);
  if (!file) {
    await replyText(interaction, "Приложите ксерокопию удостоверения или фото жетона.");
    return;
  }
  const copy = await readCopy(file);
  if (typeof copy === "string") {
    await replyText(interaction, copy);
    return;
  }
  const channel = await resolveTextChannel(interaction.guild, settings().passRequestChannelId);
  if (!channel) {
    await replyText(interaction, "Канал запросов допуска не найден. Сообщите администратору.");
    return;
  }
  const roles = leadershipRoleIds();
  let message;
  try {
    message = await channel.send({
      components: [passCard("", member, identity, purpose, starts, ends, copy.name, "Ожидает рассмотрения", true, true)],
      files: [{ attachment: copy.bytes, name: copy.name }],
      flags: V2_FLAG,
      allowedMentions: roles.length ? { parse: [], roles } : { parse: [] },
    });
  } catch (error) {
    logger.exception("Не удалось отправить запрос допуска", error);
    await replyText(interaction, "Запрос не отправился. Сообщите администратору.");
    return;
  }
  const passId = addPass({
    userId: member.id,
    userName: userTag(member),
    identity,
    purpose,
    startsAt: starts,
    endsAt: ends,
    copyName: copy.name,
    messageId: message.id,
  });
  if (!passId) {
    await message.delete().catch(() => undefined);
    await replyText(interaction, "Запрос не сохранился. Сообщите администратору.");
    return;
  }
  await message.edit({
    flags: V2_FLAG,
    components: [passCard(passId, member, identity, purpose, starts, ends, copy.name, "Ожидает рассмотрения", true, true)],
    allowedMentions: { parse: [] },
    attachments: keepAttached(message),
  }).catch((error: unknown) => logger.exception(`Не удалось пронумеровать допуск #${passId}`, error));
  logger.info(`ЗАПРОС ДОПУСКА | #${passId} | ${userTag(member)} (${member.id}) | ${identity} | ${purpose} | ${starts} — ${ends}`);
  await replyText(interaction, `Запрос допуска отправлен. Номер: #${passId}`);
}

async function personOf(interaction: AppInteraction, userId: string): Promise<GuildMember | User> {
  if (interaction.guild) {
    const member = await interaction.guild.members.fetch(userId).catch(() => null);
    if (member) return member;
  }
  return interaction.client.users.fetch(userId).catch(() => interaction.user);
}

async function onApprove(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.guild || !interaction.message) return;
  await deferV2(interaction);
  const unlock = await tryLock(interaction.message.id);
  if (!unlock) {
    await replyText(interaction, "Этот запрос уже обрабатывает другой человек.");
    return;
  }
  try {
    const member = await actorOf(interaction);
    if (!member) return;
    if (!inChannel(interaction, settings().passRequestChannelId)) {
      await replyText(interaction, "Рассмотрение доступно только в канале запросов допуска.");
      return;
    }
    if (!canReviewPass(member)) {
      await replyText(interaction, "Допуск рассматривают Начальник и заместители.");
      return;
    }
    const pass = claimPass(interaction.message.id);
    if (!pass) {
      const current = getPassByMessageId(interaction.message.id);
      await replyText(interaction, current ? `Запрос уже обработан (статус: ${current.status}).` : "Запрос не найден.");
      return;
    }
    const release = () => updatePassStatus(pass.id, "pending", "", "");
    if (member.id === pass.userId) {
      release();
      await replyText(interaction, "Нельзя рассматривать собственный запрос.");
      return;
    }
    const approved = await resolveTextChannel(interaction.guild, settings().passApprovedChannelId);
    if (!approved) {
      release();
      await replyText(interaction, "Канал одобренных допусков не найден.");
      return;
    }
    const target = await personOf(interaction, pass.userId);
    let posted;
    try {
      posted = await approved.send({
        components: [approvedPass(pass.identity, pass.purpose, pass.startsAt, pass.endsAt)],
        flags: V2_FLAG,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      release();
      logger.exception("Не удалось опубликовать допуск", error);
      await replyText(interaction, "Допуск не опубликовался. Запрос остался на рассмотрении.");
      return;
    }
    const staffTitle = getStaffTitle(member, interaction.guild);
    updatePassStatus(pass.id, "approved", member.id, userTag(member));
    setPassApprovedMessage(pass.id, posted.id);
    await interaction.message.edit({
      flags: V2_FLAG,
      components: [passCard(pass.id, target, pass.identity, pass.purpose, pass.startsAt, pass.endsAt, pass.copyName, `Одобрено ${staffTitle}`, false, false)],
      allowedMentions: { parse: [] },
      attachments: keepAttached(interaction.message),
    }).catch((error: unknown) => logger.exception(`Не удалось обновить запрос #${pass.id}`, error));
    logger.info(`ДОПУСК ОДОБРЕН | #${pass.id} | ${pass.identity} | Одобрил: ${userTag(member)} (${member.id})`);
    const [head, body] = permitLines(pass.identity, pass.purpose, pass.startsAt, pass.endsAt);
    const dmSent = await sendDm(target instanceof GuildMember ? target.user : target, [
      brief(`Допуск #${pass.id}`, `Ваш запрос допуска **одобрен** ${staffTitle}.`, [
        ["Личность", head],
        ["Допуск", body],
      ]),
    ]);
    await replyText(interaction, `Допуск #${pass.id} одобрен.\n${dmSent ? "ЛС отправлены" : "ЛС закрыты"}`);
  } finally {
    unlock();
  }
}

async function onReject(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.message) return;
  const unlock = await tryLock(interaction.message.id);
  if (!unlock) {
    await replyText(interaction, "Этот запрос уже обрабатывает другой человек.");
    return;
  }
  try {
    const member = await actorOf(interaction);
    if (!member) return;
    if (!inChannel(interaction, settings().passRequestChannelId)) {
      await replyText(interaction, "Рассмотрение доступно только в канале запросов допуска.");
      return;
    }
    if (!canReviewPass(member)) {
      await replyText(interaction, "Допуск рассматривают Начальник и заместители.");
      return;
    }
    const pass = getPassByMessageId(interaction.message.id);
    if (!pass) {
      await replyText(interaction, "Запрос не найден.");
      return;
    }
    if (pass.status !== "pending") {
      await replyText(interaction, `Запрос уже обработан (статус: ${pass.status}).`);
      return;
    }
    if (member.id === pass.userId) {
      await replyText(interaction, "Нельзя рассматривать собственный запрос.");
      return;
    }
    await showModal(interaction, modalOf("modal:pass_reject", "Причина отклонения", [
      { customId: "reason", label: "Причина отклонения", placeholder: "Укажите причину отклонения допуска", required: true, maxLength: 500, style: TextInputStyle.Paragraph },
    ]));
  } finally {
    unlock();
  }
}

async function onRejectModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild || !interaction.message) return;
  await deferV2(interaction);
  const member = await actorOf(interaction);
  if (!member) return;
  if (!inChannel(interaction, settings().passRequestChannelId)) {
    await replyText(interaction, "Рассмотрение доступно только в канале запросов допуска.");
    return;
  }
  if (!canReviewPass(member)) {
    await replyText(interaction, "Допуск рассматривают Начальник и заместители.");
    return;
  }
  const claimed = claimPass(interaction.message.id);
  if (!claimed) {
    await replyText(interaction, "Запрос уже обработан.");
    return;
  }
  if (member.id === claimed.userId) {
    updatePassStatus(claimed.id, "pending", "", "");
    await replyText(interaction, "Нельзя рассматривать собственный запрос.");
    return;
  }
  const reason = oneLine(modalValue(interaction, "reason"), 500);
  if (!reason) {
    updatePassStatus(claimed.id, "pending", "", "");
    await replyText(interaction, "Укажите причину отклонения.");
    return;
  }
  updatePassStatus(claimed.id, "rejected", member.id, userTag(member), reason);
  const target = await personOf(interaction, claimed.userId);
  const staffTitle = getStaffTitle(member, interaction.guild);
  await interaction.message.edit({
    flags: V2_FLAG,
    components: [passCard(claimed.id, target, claimed.identity, claimed.purpose, claimed.startsAt, claimed.endsAt, claimed.copyName, `Отклонено ${staffTitle}\nПричина: ${reason}`, false, false)],
    allowedMentions: { parse: [] },
    attachments: keepAttached(interaction.message),
  }).catch((error: unknown) => logger.exception(`Не удалось обновить запрос #${claimed.id}`, error));
  logger.info(`ДОПУСК ОТКЛОНЁН | #${claimed.id} | ${claimed.identity} | Отклонил: ${userTag(member)} (${member.id}) | Причина: ${reason}`);
  const person = target instanceof GuildMember ? target.user : target;
  const dmSent = await sendDm(person, [
    brief(`Допуск #${claimed.id}`, `Ваш запрос допуска **отклонён** ${staffTitle}.`, [
      ["Причина", reason],
    ]),
  ]);
  await replyText(interaction, `Запрос отклонён. Причина: ${reason}\n${dmSent ? "ЛС отправлены" : "ЛС закрыты"}`);
}

export async function handlePassInteraction(interaction: AppInteraction): Promise<boolean> {
  const id = interaction.customId;
  if (id === "panel:pass:submit") { await onSubmit(interaction); return true; }
  if (id === "pass:approve") { await onApprove(interaction); return true; }
  if (id === "pass:reject") { await onReject(interaction); return true; }
  if (id === "modal:pass") { await onPassModal(interaction); return true; }
  if (id === "modal:pass_reject") { await onRejectModal(interaction); return true; }
  return false;
}
