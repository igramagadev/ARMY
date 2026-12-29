import { ButtonStyle, GuildMember, TextInputStyle, User, type ContainerBuilder, type MessageMentionOptions } from "discord.js";
import { settings } from "../config/settings.js";
import {
  addApplication,
  addAuditRecord,
  addOrUpdateUser,
  claimApplication,
  commandRefusal,
  getApplicationByMessageId,
  getUser,
  getUserLatestApplication,
  linkUserParent,
  releaseUser,
  updateApplicationStatus,
  type ApplicationRecord,
} from "../database/db.js";
import { tryLock } from "../utils/guard.js";
import { checkCooldown } from "../utils/guard.js";
import { createLogger } from "../utils/logger.js";
import { localDateStamp } from "../utils/time.js";
import {
  blacklistBlockMessage,
  canonicalRank,
  cleanRoleName,
  discordReason,
  getCachedVal,
  getRankIndex,
  intakeLimitMessage,
  officialMethod,
  plainName,
  sanitizeUserText,
  setCachedVal,
  validateDocsUrl,
} from "../utils/personnel.js";
import {
  canManageApplications,
  canManageResignations,
  canManageRole,
  employeeRefusal,
  findRankRole,
  getStaffTitle,
  isSenior,
  punitiveRefusal,
  rankGrantRefusal,
  resolveTextChannel,
  roleCanBeGranted,
  sendDm,
  stripServiceRoles,
  syncUserRolesAndNickname,
  userTag,
} from "../utils/roles.js";
import { buildAuditContainer, postAuditContainer } from "./auditLog.js";
import { giveBlacklist } from "./blacklist.js";
import {
  actorOf,
  deferV2,
  inChannel,
  modalValue,
  replyText,
  replyV2,
  showModal,
  type AppInteraction,
} from "./interact.js";
import { actionRow, brief, button, componentTexts, containerOf, line, modalOf, profileSection, spotlight, text, V2_FLAG, type ContainerPart } from "../utils/ui.js";

const logger = createLogger("bot.applications");
const docsDrafts = new Map<string, { nickname: string; staticId: string; method: string; rank: string }>();

function joinedLine(user: GuildMember | User): string {
  const joined = "joinedAt" in user ? user.joinedAt : null;
  if (!joined) return "Неизвестно";
  const stamp = Math.floor(joined.getTime() / 1000);
  return `<t:${stamp}:f> (<t:${stamp}:R>)`;
}

function applicationCard(
  appId: number | string,
  user: GuildMember | User,
  nickname: string,
  staticId: string,
  method: string,
  rank: string,
  statusText: string,
  docs = "",
  withActions = false,
): ContainerBuilder {
  const title = appId ? `Заявка #${appId}` : "Новая заявка";
  const docsValue = docs
    ? (validateDocsUrl(docs) ? sanitizeUserText(docs) : "ссылка отклонена")
    : "";
  const parts: ContainerPart[] = [
    text(title),
    profileSection(`${user.toString()}\n\`${user.id}\` · ${joinedLine(user)}`, user.displayAvatarURL({ size: 256 })),
    line(),
    spotlight([
      ["Никнейм", sanitizeUserText(nickname)],
      ["Static ID", sanitizeUserText(staticId)],
      ["Звание", sanitizeUserText(rank)],
      ["Способ подачи", sanitizeUserText(method)],
      ["Документы", docsValue],
    ]),
  ];
  parts.push(line(), text(`**Статус:** ${sanitizeUserText(statusText)}`));
  if (withActions) {
    parts.push(actionRow(
      button("approve_app", "Одобрить", ButtonStyle.Success),
      button("reject_app", "Отклонить", ButtonStyle.Danger),
    ));
  }
  return containerOf(...parts);
}

function resignationCard(
  appId: number | string,
  user: GuildMember | User,
  nickname: string,
  staticId: string,
  rank: string,
  reason: string,
  statusText: string,
  withActions = false,
): ContainerBuilder {
  const cleanNick = sanitizeUserText(nickname);
  const cleanStatic = sanitizeUserText(staticId);
  const cleanRank = sanitizeUserText(rank);
  const cleanReason = sanitizeUserText(reason);
  const title = appId ? `Заявление на увольнение #${appId}` : "Заявление на увольнение";
  const ping = settings().ssRoleIds.map((roleId) => `<@&${roleId}>`).join(" ");
  const statement = [
    "Командованию Вооружённых Сил Российской Федерации",
    ping,
    "",
    `от ${cleanRank} ${cleanNick}`,
    "",
    "**Заявление**",
    "",
    `Я, ${cleanNick}, находящийся в звании ${cleanRank}, служебное удостоверение № ${cleanStatic} прошу Вас рассмотреть моё заявление на увольнение из рядов Вооружённых Сил Российской Федерации по причине: ${cleanReason}.`,
    "",
    `Дата: ${localDateStamp()}`,
  ].join("\n");
  const parts: ContainerPart[] = [
    text(title),
    profileSection(`${user.toString()}\n\`${user.id}\` · ${joinedLine(user)}`, user.displayAvatarURL({ size: 256 })),
    line(),
    spotlight([
      ["Никнейм", cleanNick],
      ["Static ID", cleanStatic],
      ["Звание", cleanRank],
      ["Причина", cleanReason],
    ]),
    line(),
    text("**Заявление**"),
    text(statement),
    line(),
    text(`**Статус:** ${sanitizeUserText(statusText)}`),
  ];
  if (withActions) {
    parts.push(actionRow(
      button("approve_resignation", "Одобрить", ButtonStyle.Success),
      button("reject_resignation", "Отклонить", ButtonStyle.Danger),
    ));
  }
  return containerOf(...parts);
}

function resignationMentions(): MessageMentionOptions {
  const roles = settings().ssRoleIds;
  return roles.length ? { parse: [], roles } : { parse: [] };
}

function storedReason(app: ApplicationRecord, messageText: string): string {
  if (app.reason.trim()) return app.reason.trim();
  const marker = "по причине: ";
  const start = messageText.indexOf(marker);
  if (start < 0) return "";
  let tail = messageText.slice(start + marker.length);
  for (const stop of ["\n\nДата:", "\nДата:"]) {
    const index = tail.indexOf(stop);
    if (index >= 0) tail = tail.slice(0, index);
  }
  return tail.trim().replace(/\.$/, "");
}

async function submitApplication(
  interaction: AppInteraction,
  user: GuildMember,
  nickname: string,
  staticId: string,
  method: string,
  rank: string,
  docs = "",
  methodLocked = false,
): Promise<void> {
  const cleanNick = sanitizeUserText(nickname);
  const cleanStatic = sanitizeUserText(staticId);
  const cleanRank = sanitizeUserText(rank);
  let cleanMethod = method;
  if (methodLocked) cleanMethod = sanitizeUserText(method).slice(0, 100);
  else {
    cleanMethod = officialMethod(method) ?? "";
    if (!cleanMethod) {
      const names = Object.keys(settings().applicationMethods).join(", ") || "список способов пуст";
      await replyText(interaction, `Способ подачи не из списка. Доступно: ${names}`);
      return;
    }
  }
  if (docs && !validateDocsUrl(docs)) {
    await replyText(interaction, "Нужна обычная ссылка http или https на документы.");
    return;
  }
  const blocked = blacklistBlockMessage(user.id);
  if (blocked) {
    await replyText(interaction, blocked);
    return;
  }
  const limited = intakeLimitMessage("application", user.id);
  if (limited) {
    await replyText(interaction, limited);
    return;
  }
  if (!interaction.guild) {
    await replyText(interaction, "Заявку можно отправить только на сервере.");
    return;
  }
  const review = await resolveTextChannel(interaction.guild, settings().applicationReviewChannelId);
  if (!review) {
    await replyText(interaction, "Канал для заявок не найден! Обратитесь к администратору.");
    return;
  }
  let message;
  try {
    message = await review.send({
      components: [applicationCard("", user, cleanNick, cleanStatic, cleanMethod, cleanRank, "Ожидает рассмотрения", docs, true)],
      flags: V2_FLAG,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.exception("Не удалось отправить заявку на зачисление", error);
    await replyText(interaction, "Заявка не отправилась. Сообщите администратору.");
    return;
  }
  const appId = addApplication(user.id, userTag(user), cleanNick, cleanStatic, cleanRank, cleanMethod, message.id, docs);
  await message.edit({
    flags: V2_FLAG,
    components: [applicationCard(appId, user, cleanNick, cleanStatic, cleanMethod, cleanRank, "Ожидает рассмотрения", docs, true)],
    allowedMentions: { parse: [] },
  });
  logger.info(`НОВАЯ ЗАЯВКА | Номер: #${appId} | Пользователь: ${userTag(user)} (ID: ${user.id}) | Ник: ${cleanNick} | Static ID: ${cleanStatic} | Звание: ${cleanRank} | Способ: ${cleanMethod}`);
  await replyText(interaction, `Заявка отправлена. Номер: #${appId}`);
}

async function onEmployeeApply(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton()) return;
  if (!inChannel(interaction, settings().applicationPanelChannelId)) {
    await replyText(interaction, "Заявку можно подать только через панель в её канале.");
    return;
  }
  const wait = checkCooldown(interaction.user.id, "panel:application", settings().buttonCooldownSeconds);
  if (wait != null) {
    await replyText(interaction, `Подождите ${wait.toFixed(1)} сек. перед повторным нажатием.`);
    return;
  }
  const blocked = blacklistBlockMessage(interaction.user.id);
  if (blocked) {
    await replyText(interaction, blocked);
    return;
  }
  const methods = Object.keys(settings().applicationMethods);
  if (methods.length === 0) {
    await replyText(interaction, "Список способов подачи пуст. Обратитесь к администратору.");
    return;
  }
  const userId = interaction.user.id;
  await showModal(interaction, modalOf("modal:application", "Заявка на роль", [
    { customId: "nickname", label: "Никнейм (игровой ник)", required: true, maxLength: 50, value: getCachedVal(userId, "ApplicationModal", "nickname") },
    { customId: "static_id", label: "Static ID", required: true, maxLength: 50, value: getCachedVal(userId, "ApplicationModal", "static_id") },
    { customId: "method", label: "Способ подачи", placeholder: "Выберите способ подачи", required: true, choices: methods, value: getCachedVal(userId, "ApplicationModal", "method") },
    { customId: "desired_rank", label: "Звание", placeholder: "Рядовой", required: true, maxLength: 50, value: getCachedVal(userId, "ApplicationModal", "desired_rank") },
  ]));
}

async function onOtherOrg(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton()) return;
  if (!inChannel(interaction, settings().applicationPanelChannelId)) {
    await replyText(interaction, "Заявку можно подать только через панель в её канале.");
    return;
  }
  const wait = checkCooldown(interaction.user.id, "panel:application_org", settings().buttonCooldownSeconds);
  if (wait != null) {
    await replyText(interaction, `Подождите ${wait.toFixed(1)} сек. перед повторным нажатием.`);
    return;
  }
  const blocked = blacklistBlockMessage(interaction.user.id);
  if (blocked) {
    await replyText(interaction, blocked);
    return;
  }
  await showModal(interaction, modalOf("modal:other_org", "Заявка (Другие органы)", [
    { customId: "nickname", label: "Никнейм (игровой ник)", required: true, maxLength: 50 },
    { customId: "static_id", label: "Static ID", required: true, maxLength: 50 },
    { customId: "org_name", label: "Гос. Организация", placeholder: "ФСБ, ФСНВГ, ЦГБ, Правительство...", required: true, maxLength: 100 },
    { customId: "org_rank", label: "Звание / Должность", placeholder: "Например: Майор, Министр", required: true, maxLength: 50 },
    { customId: "docs", label: "Ссылка на доказательства", placeholder: "Вставьте ссылку на скриншот / документ", required: true, maxLength: 500, style: TextInputStyle.Paragraph },
  ]));
}

async function onApplicationModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild) return;
  const member = await actorOf(interaction);
  if (!member) return;
  const method = officialMethod(modalValue(interaction, "method"));
  const rank = sanitizeUserText(modalValue(interaction, "desired_rank"));
  const nickname = sanitizeUserText(modalValue(interaction, "nickname"));
  const staticId = sanitizeUserText(modalValue(interaction, "static_id"));
  if (!method) {
    const names = Object.keys(settings().applicationMethods).join(", ") || "список способов пуст";
    await replyText(interaction, `Способ подачи не из списка. Доступно: ${names}`);
    return;
  }
  setCachedVal(member.id, "ApplicationModal", "nickname", nickname);
  setCachedVal(member.id, "ApplicationModal", "static_id", staticId);
  setCachedVal(member.id, "ApplicationModal", "desired_rank", rank);
  setCachedVal(member.id, "ApplicationModal", "method", method);
  if (getRankIndex(rank) === -1) {
    await replyText(interaction, `Звание "${rank}" не найдено в списке допустимых.\nДоступные звания: ${settings().ranks.join(", ")}`);
    return;
  }
  if (rank.toLocaleLowerCase("ru").trim() !== "рядовой") {
    docsDrafts.set(member.id, { nickname, staticId, method, rank });
    await replyV2(interaction, containerOf(
      text("# Доказательства"),
      text("Поскольку вы выбрали звание выше Рядового, необходимо прикрепить доказательства: ссылку на скриншот или документ."),
      line(),
      text("Скриншот звания, документы или иное подтверждение."),
      line("large"),
      actionRow(button(`app:attach_docs:${member.id}`, "Прикрепить доказательства", ButtonStyle.Primary)),
    ));
    return;
  }
  await deferV2(interaction);
  await submitApplication(interaction, member, nickname, staticId, method, rank);
}

async function onDocsButton(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton()) return;
  const ownerId = interaction.customId.split(":")[2] ?? "";
  if (interaction.user.id !== ownerId) {
    await replyText(interaction, "Форма открыта другим пользователем.");
    return;
  }
  const draft = docsDrafts.get(ownerId);
  if (!draft) {
    await replyText(interaction, "Форма открыта другим пользователем.");
    return;
  }
  await showModal(interaction, modalOf("modal:application_docs", "Доказательства (звание выше Рядового)", [
    { customId: "docs", label: "Ссылка на доказательства", placeholder: "Вставьте ссылку на скриншот / документ", required: true, maxLength: 500, style: TextInputStyle.Paragraph },
  ]));
}

async function onDocsModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit()) return;
  await deferV2(interaction);
  const draft = docsDrafts.get(interaction.user.id);
  const member = await actorOf(interaction);
  if (!draft || !member || !interaction.guild) {
    await replyText(interaction, "Форма открыта другим пользователем.");
    return;
  }
  const docs = modalValue(interaction, "docs").trim();
  if (!validateDocsUrl(docs)) {
    await replyText(interaction, "Нужна обычная ссылка http или https на документы.");
    return;
  }
  setCachedVal(member.id, "ApplicationModal", "docs", docs);
  await submitApplication(interaction, member, draft.nickname, draft.staticId, draft.method, draft.rank, docs);
}

async function onOtherOrgModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit()) return;
  await deferV2(interaction);
  const member = await actorOf(interaction);
  if (!member || !interaction.guild) {
    await replyText(interaction, "Заявку можно отправить только на сервере.");
    return;
  }
  const nickname = sanitizeUserText(modalValue(interaction, "nickname"));
  const staticId = sanitizeUserText(modalValue(interaction, "static_id"));
  const orgName = sanitizeUserText(modalValue(interaction, "org_name"));
  const orgRank = sanitizeUserText(modalValue(interaction, "org_rank"));
  const docs = modalValue(interaction, "docs").trim();
  if (!validateDocsUrl(docs)) {
    await replyText(interaction, "Нужна обычная ссылка http или https на документы.");
    return;
  }
  await submitApplication(interaction, member, nickname, staticId, `Запрос ролей: ${orgName}`, orgRank, docs, true);
}

async function onApproveApplication(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.guild || !interaction.message) return;
  await deferV2(interaction);
  const unlock = await tryLock(interaction.message.id);
  if (!unlock) {
    await replyText(interaction, "Эту заявку уже обрабатывает другой модератор.");
    return;
  }
  try {
    const member = await actorOf(interaction);
    if (!member) return;
    if (!inChannel(interaction, settings().applicationReviewChannelId)) {
      await replyText(interaction, "Одобрение доступно только в канале рассмотрения заявок.");
      return;
    }
    if (!canManageApplications(member)) {
      await replyText(interaction, "Недостаточно прав. Заявки рассматривает старший состав.");
      return;
    }
    const app = claimApplication(interaction.message.id);
    if (!app) {
      const current = getApplicationByMessageId(interaction.message.id);
      await replyText(interaction, current ? `Заявка уже обработана (статус: ${current.status}).` : "Заявка не найдена в базе данных.");
      return;
    }
    const release = () => updateApplicationStatus(app.id, "pending", "0", "");
    if (member.id === app.userId) {
      release();
      await replyText(interaction, "Нельзя одобрять свою собственную заявку.");
      return;
    }
    const refusal = rankGrantRefusal(member, app.rank, interaction.guild);
    if (refusal) {
      release();
      await replyText(interaction, refusal);
      return;
    }
    const rank = canonicalRank(app.rank);
    if (!rank) {
      release();
      await replyText(interaction, "Звание не из списка. Роль не выдана.");
      return;
    }
    const recertTransfer = ["перевод", "восстановление"].includes(app.method.trim().toLocaleLowerCase("ru"));
    const userDb = getUser(app.userId);
    const blocked = blacklistBlockMessage(app.userId);
    if (blocked) {
      release();
      await replyText(interaction, blocked);
      return;
    }
    if (userDb?.status === "active") {
      release();
      await replyText(interaction, "Данный сотрудник уже трудоустроен!");
      return;
    }
    const target = await interaction.guild.members.fetch(app.userId).catch(() => null);
    if (!target) {
      release();
      await replyText(interaction, `Пользователь с ID ${app.userId} покинул сервер.`);
      return;
    }
    const treeBlock = commandRefusal(member.id, target.id, isSenior(member));
    if (treeBlock) {
      release();
      await replyText(interaction, treeBlock);
      return;
    }
    if (!linkUserParent(target.id, member.id)) {
      release();
      await replyText(interaction, "Не удалось записать подчинение. Заявка не одобрена.");
      return;
    }
    const botMember = interaction.guild.members.me;
    const errors: string[] = [];
    const issued: string[] = [];
    const removed: string[] = [];
    const roleReason = discordReason("Заявка", member.id, target.id);
    let actionText = "Принять";
    let logRank = rank;
    if (recertTransfer) {
      const [stripped, stripErrors] = await stripServiceRoles(target, interaction.guild, botMember, roleReason, true);
      removed.push(...stripped);
      errors.push(...stripErrors);
      const roles = [];
      const baseRole = interaction.guild.roles.cache.get(settings().baseRoleId);
      if (roleCanBeGranted(botMember, baseRole ?? null) && baseRole && !target.roles.cache.has(baseRole.id)) roles.push(baseRole);
      const privateRole = findRankRole(interaction.guild, "Рядовой");
      if (roleCanBeGranted(botMember, privateRole) && privateRole && !target.roles.cache.has(privateRole.id)) roles.push(privateRole);
      const cadet = settings().cadetRoleId ? interaction.guild.roles.cache.get(settings().cadetRoleId) : undefined;
      if (roleCanBeGranted(botMember, cadet ?? null) && cadet && !target.roles.cache.has(cadet.id)) roles.push(cadet);
      const recert = settings().recertificationRoleId ? interaction.guild.roles.cache.get(settings().recertificationRoleId) : undefined;
      if (roleCanBeGranted(botMember, recert ?? null) && recert && !target.roles.cache.has(recert.id)) roles.push(recert);
      if (roles.length) {
        try {
          await target.roles.add(roles, roleReason);
          issued.push(...roles.map((role) => cleanRoleName(role.name)));
        } catch (error) {
          errors.push(`Выдать роли: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      let nick = `Переаттестация | ${app.nickname}`;
      if (nick.length > 32) nick = `Переаттестация | ${app.nickname.slice(0, Math.max(32 - "Переаттестация | ".length, 0))}`;
      try {
        await target.setNickname(nick, roleReason);
      } catch (error) {
        errors.push(`Ник: ${error instanceof Error ? error.message : String(error)}`);
      }
      addOrUpdateUser(target.id, app.nickname, app.staticId, "Переаттестация", "active");
      if (!linkUserParent(target.id, member.id)) errors.push("Не удалось записать подчинение");
      actionText = "Принять (на Переаттестацию)";
      logRank = "Переаттестация";
    } else {
      if (!findRankRole(interaction.guild, rank)) {
        release();
        await replyText(interaction, `Роль звания «${rank}» не найдена. Заявка не одобрена.`);
        return;
      }
      const [newIssued, newRemoved, newErrors] = await syncUserRolesAndNickname(target, interaction.guild, rank, botMember, {
        nicknameOverride: app.nickname,
        reason: roleReason,
      });
      issued.push(...newIssued);
      removed.push(...newRemoved);
      errors.push(...newErrors);
      addOrUpdateUser(target.id, app.nickname, app.staticId, rank, "active");
      if (!linkUserParent(target.id, member.id)) errors.push("Не удалось записать подчинение");
    }
    updateApplicationStatus(app.id, "issued", member.id, userTag(member));
    if (!addAuditRecord({
      action: actionText,
      targetUserId: target.id,
      targetUserName: userTag(target),
      targetStaticId: app.staticId,
      targetRank: logRank,
      targetPosition: ["рядовой", "ефрейтор", "переаттестация"].includes(logRank.toLocaleLowerCase("ru")) ? "Академия" : "",
      method: app.method,
      reason: `Одобрение заявки на роль (#${app.id})`,
      performedById: member.id,
      performedByName: userTag(member),
      issuedRoles: issued.length ? issued.join(", ") : "Нет",
      removedRoles: removed.length ? removed.join(", ") : "Нет",
    })) errors.push("Запись аудита не сохранена");
    await postAuditContainer(interaction.guild, buildAuditContainer({
      actionVerb: "принимает",
      performer: member,
      target,
      staticId: app.staticId,
      newRank: logRank,
      reason: `Одобрение заявки на роль (#${app.id})`,
      issuedRoles: issued.length ? issued.join(", ") : null,
      removedRoles: removed.length ? removed.join(", ") : null,
    }));
    const staffTitle = getStaffTitle(member, interaction.guild);
    let status = `Одобрено ${staffTitle}`;
    if (issued.length) status += `\nВыданные роли: ${issued.join(", ")}`;
    if (removed.length) status += `\nСнятые роли: ${removed.join(", ")}`;
    if (errors.length) status += `\nОшибки: ${errors.join(", ")}`;
    await interaction.message.edit({
      flags: V2_FLAG,
      components: [applicationCard(app.id, target, app.nickname, app.staticId, app.method, rank, status, app.docs)],
      allowedMentions: { parse: [] },
    });
    logger.info(`ЗАЯВКА ОДОБРЕНА + РОЛИ ВЫДАНЫ | Номер: #${app.id} | Пользователь: ${app.userName} (${app.userId}) | Ник: ${app.nickname} | Static ID: ${app.staticId} | Звание: ${rank} | Способ: ${app.method} | Одобрил: ${userTag(member)} (ID: ${member.id}) | Выданные роли: ${issued.join(", ") || "Нет"}`);
    const dm = brief(`Уведомление по заявке #${app.id}`, `Ваша заявка на роль была **одобрена** ${staffTitle}.`, [
      ["Звание", rank],
      ["Выданные роли", issued.join(", ") || "Нет"],
    ]);
    const dmSent = await sendDm(target.user, [dm]);
    let response = `Заявка одобрена! Роли выданы ${target.toString()}.\n${dmSent ? "ЛС отправлены" : "ЛС закрыты"}`;
    if (errors.length) response += `\nОшибки: ${errors.join(", ")}`;
    await replyText(interaction, response);
  } finally {
    unlock();
  }
}

async function onRejectApplication(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.message) return;
  const unlock = await tryLock(interaction.message.id);
  if (!unlock) {
    await replyText(interaction, "Эту заявку уже обрабатывает другой модератор.");
    return;
  }
  try {
    const member = await actorOf(interaction);
    if (!member) return;
    if (!inChannel(interaction, settings().applicationReviewChannelId)) {
      await replyText(interaction, "Отклонение доступно только в канале рассмотрения заявок.");
      return;
    }
    if (!canManageApplications(member)) {
      await replyText(interaction, "Недостаточно прав. Заявки рассматривает старший состав.");
      return;
    }
    const app = getApplicationByMessageId(interaction.message.id);
    if (!app) {
      await replyText(interaction, "Заявка не найдена.");
      return;
    }
    if (app.status !== "pending") {
      await replyText(interaction, `Заявка уже обработана (статус: ${app.status}).`);
      return;
    }
    if (member.id === app.userId) {
      await replyText(interaction, "Нельзя отклонять свою собственную заявку.");
      return;
    }
    await showModal(interaction, modalOf("modal:reject_app", "Причина отклонения", [
      { customId: "reason", label: "Причина отклонения", placeholder: "Укажите причину отклонения заявки", required: true, maxLength: 500, style: TextInputStyle.Paragraph },
    ]));
  } finally {
    unlock();
  }
}

async function onRejectApplicationModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild || !interaction.message) return;
  await deferV2(interaction);
  const member = await actorOf(interaction);
  if (!member) return;
  if (!inChannel(interaction, settings().applicationReviewChannelId)) {
    await replyText(interaction, "Отклонение доступно только в канале рассмотрения заявок.");
    return;
  }
  if (!canManageApplications(member)) {
    await replyText(interaction, "Недостаточно прав.");
    return;
  }
  const claimed = claimApplication(interaction.message.id);
  if (!claimed) {
    await replyText(interaction, "Заявка уже обработана.");
    return;
  }
  const reason = modalValue(interaction, "reason").trim();
  updateApplicationStatus(claimed.id, "rejected", member.id, userTag(member));
  const target = interaction.guild.members.cache.get(claimed.userId)
    ?? await interaction.client.users.fetch(claimed.userId).catch(() => interaction.user);
  const staffTitle = getStaffTitle(member, interaction.guild);
  await interaction.message.edit({
    flags: V2_FLAG,
    components: [applicationCard(claimed.id, target, claimed.nickname, claimed.staticId, claimed.method, claimed.rank, `Отклонено ${staffTitle}\nПричина: ${reason}`, claimed.docs)],
    allowedMentions: { parse: [] },
  });
  logger.info(`ЗАЯВКА ОТКЛОНЕНА | Номер: #${claimed.id} | Пользователь: ${claimed.userName} (${claimed.userId}) | Ник: ${claimed.nickname} | Static ID: ${claimed.staticId} | Звание: ${claimed.rank} | Способ: ${claimed.method} | Отклонил: ${userTag(member)} (ID: ${member.id}) | Причина: ${reason}`);
  let dmStatus = "ЛС закрыты";
  if (target) {
    const dm = brief(`Уведомление по заявке #${claimed.id}`, `Ваша заявка на роль была **отклонена** ${staffTitle}.`, [
      ["Причина", reason],
      ["Сервер", interaction.guild.name],
    ]);
    const person = "user" in target ? target.user : target;
    if (await sendDm(person, [dm])) dmStatus = "ЛС отправлены";
  } else dmStatus = "Пользователь покинул сервер";
  await replyText(interaction, `Заявка отклонена. Причина: ${reason}\n${dmStatus}`);
}

async function onResign(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.guild) return;
  if (!inChannel(interaction, settings().resignationPanelChannelId)) {
    await replyText(interaction, "Заявление можно подать только через панель в её канале.");
    return;
  }
  const wait = checkCooldown(interaction.user.id, "panel:resignation", settings().buttonCooldownSeconds);
  if (wait != null) {
    await replyText(interaction, `Подождите ${wait.toFixed(1)} сек. перед повторным нажатием.`);
    return;
  }
  const member = await actorOf(interaction);
  const refusal = employeeRefusal(member, getUser(interaction.user.id), true);
  if (refusal) {
    await replyText(interaction, refusal);
    return;
  }
  const latest = getUserLatestApplication(interaction.user.id);
  const userId = interaction.user.id;
  await showModal(interaction, modalOf("modal:resignation", "Заявление на увольнение", [
    { customId: "nickname", label: "Имя Фамилия (Никнейм)", required: true, maxLength: 50, value: getCachedVal(userId, "ResignationModal", "nickname") || latest?.nickname || "" },
    { customId: "static_id", label: "Номер удостоверения (Static ID)", required: true, maxLength: 50, value: getCachedVal(userId, "ResignationModal", "static_id") || latest?.staticId || "" },
    { customId: "current_rank", label: "Текущее звание", required: true, maxLength: 50, value: getCachedVal(userId, "ResignationModal", "current_rank") },
    { customId: "reason", label: "Причина увольнения", required: true, maxLength: 500, style: TextInputStyle.Paragraph, value: getCachedVal(userId, "ResignationModal", "reason") },
  ]));
}

async function onResignationModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit()) return;
  await deferV2(interaction);
  const member = await actorOf(interaction);
  if (!member || !interaction.guild) {
    await replyText(interaction, "Заявление можно отправить только на сервере.");
    return;
  }
  const nickname = sanitizeUserText(modalValue(interaction, "nickname"));
  const staticId = sanitizeUserText(modalValue(interaction, "static_id"));
  const rank = sanitizeUserText(modalValue(interaction, "current_rank"));
  const reason = sanitizeUserText(modalValue(interaction, "reason"));
  const limited = intakeLimitMessage("resignation", member.id);
  if (limited) {
    await replyText(interaction, limited);
    return;
  }
  setCachedVal(member.id, "ResignationModal", "reason", reason);
  setCachedVal(member.id, "ResignationModal", "nickname", nickname);
  setCachedVal(member.id, "ResignationModal", "static_id", staticId);
  setCachedVal(member.id, "ResignationModal", "current_rank", rank);
  const refusal = employeeRefusal(member, getUser(member.id), true);
  if (refusal) {
    await replyText(interaction, refusal);
    return;
  }
  const review = await resolveTextChannel(interaction.guild, settings().resignationReviewChannelId);
  if (!review) {
    await replyText(interaction, "Канал для заявлений на увольнение не найден! Обратитесь к администратору.");
    return;
  }
  let message;
  try {
    message = await review.send({
      components: [resignationCard("", member, nickname, staticId, rank, reason, "Ожидает рассмотрения", true)],
      flags: V2_FLAG,
      allowedMentions: resignationMentions(),
    });
  } catch (error) {
    logger.exception("Не удалось отправить заявление на увольнение", error);
    await replyText(interaction, "Заявление не отправилось. Сообщите администратору.");
    return;
  }
  const appId = addApplication(member.id, userTag(member), nickname, staticId, rank, "Увольнение", message.id, "", reason);
  await message.edit({
    flags: V2_FLAG,
    components: [resignationCard(appId, member, nickname, staticId, rank, reason, "Ожидает рассмотрения", true)],
    allowedMentions: resignationMentions(),
  });
  logger.info(`НОВОЕ ЗАЯВЛЕНИЕ НА УВОЛЬНЕНИЕ | Номер: #${appId} | Пользователь: ${userTag(member)} (ID: ${member.id}) | Ник: ${nickname} | Static ID: ${staticId} | Текущее звание: ${rank}`);
  await replyText(interaction, `Заявление на увольнение отправлено! Номер: #${appId}`);
}

async function onApproveResignation(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.guild || !interaction.message) return;
  const member = await actorOf(interaction);
  if (!member) return;
  if (!inChannel(interaction, settings().resignationReviewChannelId)) {
    await replyText(interaction, "Заявление рассматривается только в своём канале.");
    return;
  }
  if (!canManageResignations(member)) {
    await replyText(interaction, "Недостаточно прав. ");
    return;
  }
  const app = getApplicationByMessageId(interaction.message.id);
  if (!app) {
    await replyText(interaction, "Заявление не найдено.");
    return;
  }
  if (app.status !== "pending") {
    await replyText(interaction, `Заявление уже обработано (статус: ${app.status}).`);
    return;
  }
  if (member.id === app.userId) {
    await replyText(interaction, "Нельзя одобрять своё собственное заявление.");
    return;
  }
  const target = await interaction.guild.members.fetch(app.userId).catch(() => null);
  if (!target) {
    await replyText(interaction, `Пользователь с ID ${app.userId} покинул сервер.`);
    return;
  }
  const refusal = employeeRefusal(target, getUser(app.userId), false);
  if (refusal) {
    await replyText(interaction, refusal);
    return;
  }
  await showModal(interaction, modalOf("modal:resignation_approve", "Одобрение увольнения", [
    { customId: "bl_decision", label: "Занести в ЧС? (Да / Нет)", required: true, maxLength: 10 },
    { customId: "bl_duration", label: "Срок ЧС (если Да)", required: false, placeholder: "Например: 15 дней, 2 месяца, навсегда", maxLength: 50 },
    { customId: "bl_reason", label: "Причина занесения в ЧС", required: false, placeholder: "Укажите причину (если занести в ЧС)", maxLength: 200 },
  ]));
}

async function onApproveResignationModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild || !interaction.message) return;
  await deferV2(interaction);
  const unlock = await tryLock(interaction.message.id);
  if (!unlock) {
    await replyText(interaction, "Это заявление уже обрабатывает другой модератор.");
    return;
  }
  try {
    const app = getApplicationByMessageId(interaction.message.id);
    if (!app || app.status !== "pending") {
      await replyText(interaction, "Заявление уже было обработано.");
      return;
    }
    const member = await actorOf(interaction);
    const target = await interaction.guild.members.fetch(app.userId).catch(() => null);
    if (!member || !target) {
      await replyText(interaction, "Сотрудник покинул сервер.");
      return;
    }
    const treeBlock = commandRefusal(member.id, target.id, isSenior(member));
    if (treeBlock) {
      await replyText(interaction, treeBlock);
      return;
    }
    if (!inChannel(interaction, settings().resignationReviewChannelId)) {
      await replyText(interaction, "Заявление рассматривается только в своём канале.");
      return;
    }
    if (!canManageResignations(member)) {
      await replyText(interaction, "Недостаточно прав.");
      return;
    }
    const stored = getUser(target.id);
    const penalty = punitiveRefusal(member, interaction.guild, target, target.id, stored?.rank);
    if (penalty) {
      await replyText(interaction, penalty);
      return;
    }
    const roleReason = discordReason("Увольнение", member.id, target.id);
    const [removed, stripErrors] = await stripServiceRoles(target, interaction.guild, interaction.guild.members.me, roleReason);
    const errors = [...stripErrors];
    const issued: string[] = [];
    const fired = settings().firedRoleId ? interaction.guild.roles.cache.get(settings().firedRoleId) : undefined;
    if (fired && !target.roles.cache.has(fired.id) && canManageRole(interaction.guild.members.me, fired)) {
      try {
        await target.roles.add(fired, roleReason);
        issued.push(cleanRoleName(fired.name));
      } catch (error) {
        errors.push(`Уволен: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const base = plainName(app.nickname && !["Не указан", ""].includes(app.nickname) ? app.nickname : target.displayName);
    try {
      await target.setNickname(`Уволен | ${base}`.length > 32 ? `Уволен | ${base.slice(0, Math.max(32 - "Уволен | ".length, 0))}` : `Уволен | ${base}`, roleReason);
    } catch (error) {
      errors.push(`Ошибка изменения ника: ${error instanceof Error ? error.message : String(error)}`);
    }
    updateApplicationStatus(app.id, "issued", member.id, userTag(member));
    releaseUser(target.id);
    const reason = app.reason.trim() || "Не указана";
    addAuditRecord({
      action: "Уволить",
      targetUserId: target.id,
      targetUserName: userTag(target),
      targetStaticId: app.staticId,
      method: "Заявление",
      reason,
      performedById: member.id,
      performedByName: userTag(member),
      issuedRoles: issued.length ? issued.join(", ") : "Нет",
      removedRoles: removed.length ? removed.join(", ") : "Нет",
    });
    await postAuditContainer(interaction.guild, buildAuditContainer({
      actionVerb: "увольняет",
      performer: member,
      target,
      staticId: app.staticId,
      reason,
    }));
    const staffTitle = getStaffTitle(member, interaction.guild);
    let status = `Одобрено ${staffTitle}\nСотрудник уволен`;
    if (removed.length) status += `\nСняты роли: ${removed.join(", ")}`;
    if (errors.length) status += `\nОшибки: ${errors.join(", ")}`;
    await interaction.message.edit({
      flags: V2_FLAG,
      components: [resignationCard(app.id, target, app.nickname, app.staticId, app.rank, reason, status)],
      allowedMentions: resignationMentions(),
    });
    if (["да", "yes", "д", "y", "+"].includes(modalValue(interaction, "bl_decision").trim().toLocaleLowerCase("ru"))) {
      errors.push(...await giveBlacklist(interaction.guild, target, {
        userId: target.id,
        nickname: base,
        staticId: app.staticId,
        reason: modalValue(interaction, "bl_reason").trim() || reason,
        duration: modalValue(interaction, "bl_duration").trim(),
        addedBy: member.user,
      }));
    }
    logger.info(`ЗАЯВЛЕНИЕ НА УВОЛЬНЕНИЕ ОДОБРЕНО | Номер: #${app.id} | Сотрудник: ${userTag(target)} (ID: ${target.id}) | Выполнил: ${userTag(member)} (ID: ${member.id}) | Снятые роли: ${removed.join(", ")}`);
    const dm = brief(`Уведомление об увольнении #${app.id}`, `Ваше заявление на увольнение было **одобрено** ${staffTitle}.`, [
      ["Снятые роли", removed.join(", ") || "Нет"],
    ]);
    const dmSent = await sendDm(target.user, [dm]);
    let done = `Заявление одобрено, роли с ${target.toString()} сняты.\nПричина: ${reason}\n${dmSent ? "ЛС отправлены" : "ЛС закрыты"}`;
    if (errors.length) done += `\nОшибки: ${errors.join(", ")}`;
    await replyText(interaction, done);
  } finally {
    unlock();
  }
}

async function onRejectResignation(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.message) return;
  const member = await actorOf(interaction);
  if (!member) return;
  if (!inChannel(interaction, settings().resignationReviewChannelId)) {
    await replyText(interaction, "Заявление рассматривается только в своём канале.");
    return;
  }
  if (!canManageResignations(member)) {
    await replyText(interaction, "Недостаточно прав. ");
    return;
  }
  const app = getApplicationByMessageId(interaction.message.id);
  if (!app) {
    await replyText(interaction, "Заявление не найдено.");
    return;
  }
  if (app.status !== "pending") {
    await replyText(interaction, `Заявление уже обработано (статус: ${app.status}).`);
    return;
  }
  if (member.id === app.userId) {
    await replyText(interaction, "Нельзя отклонять своё собственное заявление.");
    return;
  }
  await showModal(interaction, modalOf("modal:resignation_reject", "Причина отклонения", [
    { customId: "reason", label: "Причина отклонения", placeholder: "Укажите причину отклонения заявления на увольнение", required: true, maxLength: 500, style: TextInputStyle.Paragraph },
  ]));
}

async function onRejectResignationModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild || !interaction.message) return;
  await deferV2(interaction);
  const member = await actorOf(interaction);
  if (!member) return;
  if (!inChannel(interaction, settings().resignationReviewChannelId)) {
    await replyText(interaction, "Заявление рассматривается только в своём канале.");
    return;
  }
  if (!canManageResignations(member)) {
    await replyText(interaction, "Недостаточно прав.");
    return;
  }
  const claimed = claimApplication(interaction.message.id);
  if (!claimed) {
    await replyText(interaction, "Заявление уже обработано.");
    return;
  }
  const reason = modalValue(interaction, "reason").trim();
  const original = claimed.reason.trim() || storedReason(claimed, componentTexts(interaction.message.components).join("\n")) || "Не указана";
  updateApplicationStatus(claimed.id, "rejected", member.id, userTag(member));
  const target = interaction.guild.members.cache.get(claimed.userId)
    ?? await interaction.client.users.fetch(claimed.userId).catch(() => interaction.user);
  const staffTitle = getStaffTitle(member, interaction.guild);
  await interaction.message.edit({
    flags: V2_FLAG,
    components: [resignationCard(claimed.id, target, claimed.nickname, claimed.staticId, claimed.rank, original, `Отклонено ${staffTitle}\nПричина отклонения: ${reason}`)],
    allowedMentions: resignationMentions(),
  });
  logger.info(`ЗАЯВЛЕНИЕ НА УВОЛЬНЕНИЕ ОТКЛОНЕНО | Номер: #${claimed.id} | Сотрудник: ${claimed.userName} (${claimed.userId}) | Отклонил: ${userTag(member)} (ID: ${member.id}) | Причина: ${reason}`);
  let dmStatus = "ЛС закрыты";
  if (target) {
    const dm = brief(`Уведомление об увольнении #${claimed.id}`, `Ваше заявление на увольнение было **отклонено** ${staffTitle}.`, [
      ["Причина отклонения", reason],
      ["Сервер", interaction.guild.name],
    ]);
    const person = "user" in target ? target.user : target;
    if (await sendDm(person, [dm])) dmStatus = "ЛС отправлены";
  } else dmStatus = "Пользователь покинул сервер";
  await replyText(interaction, `Заявление на увольнение отклонено. Причина: ${reason}\n${dmStatus}`);
}

export async function handleApplicationInteraction(interaction: AppInteraction): Promise<boolean> {
  const id = interaction.customId;
  if (id === "panel:application:submit") { await onEmployeeApply(interaction); return true; }
  if (id === "panel:application:other_org") { await onOtherOrg(interaction); return true; }
  if (id === "panel:resignation:submit") { await onResign(interaction); return true; }
  if (id === "approve_app") { await onApproveApplication(interaction); return true; }
  if (id === "reject_app") { await onRejectApplication(interaction); return true; }
  if (id === "approve_resignation") { await onApproveResignation(interaction); return true; }
  if (id === "reject_resignation") { await onRejectResignation(interaction); return true; }
  if (id.startsWith("app:attach_docs")) { await onDocsButton(interaction); return true; }
  if (id === "modal:application") { await onApplicationModal(interaction); return true; }
  if (id === "modal:application_docs") { await onDocsModal(interaction); return true; }
  if (id === "modal:other_org") { await onOtherOrgModal(interaction); return true; }
  if (id === "modal:reject_app") { await onRejectApplicationModal(interaction); return true; }
  if (id === "modal:resignation") { await onResignationModal(interaction); return true; }
  if (id === "modal:resignation_approve") { await onApproveResignationModal(interaction); return true; }
  if (id === "modal:resignation_reject") { await onRejectResignationModal(interaction); return true; }
  return false;
}
