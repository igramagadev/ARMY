import { ButtonStyle, TextInputStyle } from "discord.js";
import { settings } from "../config/settings.js";
import {
  addAuditRecord,
  addOrUpdateUser,
  addStaffRequest,
  claimStaffRequest,
  commandRefusal,
  consumeStaffBlacklist,
  getStaffRequestByMessageId,
  getUser,
  releaseUser,
  updateStaffRequestStatus,
  type StaffRequestRecord,
} from "../database/db.js";
import { checkCooldown } from "../utils/guard.js";
import { createLogger } from "../utils/logger.js";
import {
  canonicalRank,
  getRequestSession,
  intakeLimitMessage,
  plainName,
  isPromotionCheckError,
  promotionCooldownNotice,
  sanitizeUserText,
  setRequestSession,
  wantsBlacklist,
} from "../utils/personnel.js";
import {
  canManageAudit,
  canManageRole,
  canSubmitRequest,
  discordReason,
  employeeRefusal,
  getMemberRankIndex,
  getStaffTitle,
  memberRankName,
  punitiveRefusal,
  rankGrantRefusal,
  resolveTextChannel,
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
  targetMember,
  type AppInteraction,
} from "./interact.js";
import { actionRow, brief, button, componentTexts, containerOf, line, modalOf, screen, spread, stringSelect, text, userSelect, V2_FLAG, type ContainerPart } from "../utils/ui.js";

const logger = createLogger("bot.staff");

function requestCard(input: {
  targetMention: string;
  action: string;
  reason: string;
  oldRank: string;
  newRank: string;
  wantBl: boolean;
  blDuration: string;
  statusText: string;
  performerMention?: string;
  notice?: string;
  actions?: "review" | "blacklist" | null;
}) {
  const reason = sanitizeUserText(input.reason);
  const oldRank = sanitizeUserText(input.oldRank);
  const newRank = sanitizeUserText(input.newRank || "");
  const statusText = sanitizeUserText(input.statusText);
  const blDuration = sanitizeUserText(input.blDuration || "");
  const notice = sanitizeUserText(input.notice ?? "");
  const title = input.action === "Fire"
    ? "Рапорт на увольнение"
    : `Рапорт на ${input.action === "Promote" ? "повышение" : "понижение"}`;
  const rows: Array<[string, string]> = [["Сотрудник", input.targetMention]];
  if (input.action === "Fire") {
    rows.push(["Причина", reason], ["ЧС", input.wantBl ? `Да${blDuration ? ` (Срок: ${blDuration})` : ""}` : "Нет"]);
  } else {
    rows.push(["Изменение", `${oldRank} -> ${newRank}`], ["Причина", reason]);
  }
  const parts: ContainerPart[] = [text(`# ${title}`), line(), ...spread(rows)];
  if (input.performerMention) parts.push(text(`**Подал рапорт:** ${input.performerMention}`));
  if (notice) parts.push(line(), text(notice));
  parts.push(line("large"), text(`**Статус:** ${statusText}`));
  if (input.actions === "review") {
    parts.push(actionRow(
      button("req:approve", "Одобрить", ButtonStyle.Success),
      button("req:deny", "Отклонить", ButtonStyle.Danger),
    ));
  }
  if (input.actions === "blacklist") {
    parts.push(actionRow(button("req:confirm_bl", "Подтвердить ЧС", ButtonStyle.Danger)));
  }
  return containerOf(...parts);
}

function reportAuthor(interaction: AppInteraction): string {
  if (!interaction.isButton() && !interaction.isStringSelectMenu()) return "";
  for (const chunk of componentTexts(interaction.message?.components ?? [])) {
    const marker = "Подал рапорт:";
    const index = chunk.indexOf(marker);
    if (index >= 0) return chunk.slice(index + marker.length).trim();
  }
  return "";
}

async function submitRequest(interaction: AppInteraction, reason: string, wantBl: boolean | null, blDuration: string | null): Promise<void> {
  const session = getRequestSession(interaction.user.id);
  if (!session) {
    await replyText(interaction, "Сессия истекла.");
    return;
  }
  await deferV2(interaction);
  const limited = intakeLimitMessage("staff", interaction.user.id);
  if (limited) {
    await replyText(interaction, limited);
    return;
  }
  const guild = interaction.guild;
  if (!guild || !settings().staffRequestsChannelId) {
    await replyText(interaction, "Канал для рапортов не настроен (STAFF_REQUESTS_CHANNEL_ID).");
    return;
  }
  const channel = await resolveTextChannel(guild, settings().staffRequestsChannelId);
  if (!channel) {
    await replyText(interaction, "Канал для рапортов не найден на сервере.");
    return;
  }
  const action = session.action ?? "";
  const notice = action === "Promote" ? promotionCooldownNotice(session.target_id ?? "", session.old_rank ?? "") : "";
  if (isPromotionCheckError(notice)) {
    await replyText(interaction, notice);
    return;
  }
  const message = await channel.send({
    components: [requestCard({
      targetMention: session.target_mention ?? "",
      action,
      reason,
      oldRank: session.old_rank ?? "",
      newRank: session.new_rank ?? "",
      wantBl: Boolean(wantBl),
      blDuration: blDuration ?? "",
      statusText: "Ожидает рассмотрения",
      performerMention: interaction.user.toString(),
      notice,
      actions: "review",
    })],
    flags: V2_FLAG,
    allowedMentions: { parse: [] },
  });
  const saved = addStaffRequest({
    messageId: message.id,
    targetId: session.target_id ?? "",
    targetMention: session.target_mention ?? "",
    action,
    reason,
    oldRank: session.old_rank ?? "",
    newRank: session.new_rank ?? "",
    wantBl,
    blDuration,
    submitterId: interaction.user.id,
    submitterMention: interaction.user.toString(),
  });
  if (!saved) {
    await replyText(interaction, "Рапорт отправлен в канал, но не сохранился в базе. Сообщите администратору.");
    return;
  }
  await replyText(interaction, "Ваш рапорт успешно отправлен на рассмотрение старшему составу.");
}

async function refreshRoster(guildId: string, guild: NonNullable<AppInteraction["guild"]>): Promise<void> {
  void guildId;
  const { updateCppsRoster } = await import("../utils/roster.js");
  void updateCppsRoster(guild).catch((error: unknown) => logger.exception("Не удалось обновить состав ЦППС", error));
}

export async function handleStaffInteraction(interaction: AppInteraction): Promise<boolean> {
  const id = interaction.customId;
  const known = id === "panel:staff_request:submit" || id.startsWith("req:") || id === "modal:staff_reason" || id === "modal:staff_fire";
  if (!known) return false;
  if (id === "panel:staff_request:submit" && interaction.isButton()) {
    if (!inChannel(interaction, settings().staffRequestsPanelChannelId)) {
      await replyText(interaction, "Рапорт можно подать только через панель в её канале.");
      return true;
    }
    const member = await actorOf(interaction);
    if (!member || !canSubmitRequest(member)) {
      await replyText(interaction, "У вас нет прав подавать рапорты (доступно от Старшины).");
      return true;
    }
    const wait = checkCooldown(interaction.user.id, "panel:report", settings().buttonCooldownSeconds);
    if (wait != null) {
      await replyText(interaction, `Подождите ${wait.toFixed(1)} сек. перед повторным нажатием.`);
      return true;
    }
    await replyV2(interaction, screen(
      "### Рапорт\nВыберите сотрудника, на которого подаёте рапорт.",
      userSelect("req:select_user", "Выберите сотрудника..."),
    ));
    return true;
  }
  if (id === "req:select_user" && interaction.isUserSelectMenu() && interaction.guild) {
    const picked = interaction.users.first();
    if (!picked) return true;
    if (interaction.user.id === picked.id) {
      await replyText(interaction, "Нельзя писать рапорт на самого себя.");
      return true;
    }
    const member = await targetMember(interaction);
    const userDb = getUser(picked.id);
    const actor = await actorOf(interaction);
    const refusal = employeeRefusal(member, userDb, false);
    if (refusal || !actor) {
      await replyText(interaction, refusal ?? "Он не является сотрудником.");
      return true;
    }
    const treeBlock = commandRefusal(actor.id, picked.id, canManageAudit(actor));
    if (treeBlock) {
      await replyText(interaction, treeBlock);
      return true;
    }
    setRequestSession(actor.id, {
      target_id: picked.id,
      target_name: member?.displayName ?? picked.username,
      target_mention: picked.toString(),
      old_rank: userDb?.rank || "Нет звания",
      static_id: userDb?.staticId || "Не указан",
    });
    await replyV2(interaction, containerOf(
      text("# Рапорт"),
      text(`${picked.toString()}`),
      line(),
      ...spread([
        ["Звание", userDb?.rank || "нет звания"],
        ["Static ID", userDb?.staticId || "не указан"],
      ]),
      line(),
      text("Выберите действие."),
      actionRow(stringSelect("req:select_action", "Что сделать с сотрудником?", [
        { label: "Повысить", value: "Promote", description: "Рапорт на повышение сотрудника" },
        { label: "Понизить", value: "Demote", description: "Рапорт на понижение сотрудника" },
        { label: "Уволить", value: "Fire", description: "Рапорт на увольнение сотрудника" },
      ])),
    ));
    return true;
  }
  if (id === "req:select_action" && interaction.isStringSelectMenu()) {
    const action = interaction.values[0] ?? "";
    const session = getRequestSession(interaction.user.id);
    const actor = await actorOf(interaction);
    if (!session || !actor || !interaction.guild) {
      await replyText(interaction, "Сессия истекла.");
      return true;
    }
    session.action = action;
    const target = await interaction.guild.members.fetch(session.target_id ?? "").catch(() => null);
    const refusal = employeeRefusal(target, getUser(session.target_id ?? ""), false);
    if (refusal) {
      await replyText(interaction, refusal);
      return true;
    }
    if (action === "Fire") {
      const stored = getUser(session.target_id ?? "");
      const penalty = punitiveRefusal(actor, interaction.guild, target, session.target_id ?? "", stored?.rank);
      if (penalty) {
        await replyText(interaction, penalty);
        return true;
      }
      await showModal(interaction, modalOf("modal:staff_fire", "Рапорт (Увольнение)", [
        { customId: "reason", label: "Причина увольнения / Рапорт", required: true, maxLength: 500, style: TextInputStyle.Paragraph },
        { customId: "bl_decision", label: "Занести в ЧС? (Да / Нет)", required: true, maxLength: 10 },
        { customId: "bl_duration", label: "Срок ЧС (если Да)", required: false, placeholder: "Пример: 30 дней, Навсегда", maxLength: 50 },
      ]));
      return true;
    }
    const currentRank = session.old_rank ?? "";
    const index = settings().ranks.indexOf(currentRank);
    const performerIndex = getMemberRankIndex(actor, interaction.guild);
    if (performerIndex === -1) {
      await replyText(interaction, "Не удалось определить ваше звание. Рапорт на изменение звания недоступен.");
      return true;
    }
    let valid: string[] = [];
    if (action === "Demote") {
      if (index <= 0) {
        await replyText(interaction, `Сотрудник имеет звание '${currentRank}', понижать некуда.`);
        return true;
      }
      valid = settings().ranks.slice(0, index);
    } else {
      if (index >= performerIndex) {
        await replyText(interaction, `Вы не можете повысить сотрудника, его звание (${currentRank}) выше или равно вашему.`);
        return true;
      }
      valid = settings().ranks.slice(index + 1, performerIndex + 1);
    }
    if (valid.length === 0) {
      await replyText(interaction, "Нет доступных званий.");
      return true;
    }
    let prompt = "### Выберите новое звание";
    if (action === "Promote") {
      const notice = promotionCooldownNotice(session.target_id ?? "", currentRank);
      if (isPromotionCheckError(notice)) {
        await replyText(interaction, notice);
        return true;
      }
      if (notice) prompt = `${prompt}\n\n${notice}`;
    }
    await replyV2(interaction, screen(
      prompt,
      stringSelect("req:select_rank", "Выберите звание...", valid.map((rank) => ({ label: rank, value: rank }))),
    ));
    return true;
  }
  if (id === "req:select_rank" && interaction.isStringSelectMenu()) {
    const session = getRequestSession(interaction.user.id);
    if (session) session.new_rank = interaction.values[0] ?? "";
    await showModal(interaction, modalOf("modal:staff_reason", "Рапорт (Повышение/Понижение)", [
      { customId: "reason", label: "Причина / Рапорт", required: true, maxLength: 500, style: TextInputStyle.Paragraph },
    ]));
    return true;
  }
  if (id === "modal:staff_reason" && interaction.isModalSubmit()) {
    await submitRequest(interaction, sanitizeUserText(modalValue(interaction, "reason")), null, null);
    return true;
  }
  if (id === "modal:staff_fire" && interaction.isModalSubmit()) {
    const decision = modalValue(interaction, "bl_decision");
    await submitRequest(
      interaction,
      sanitizeUserText(modalValue(interaction, "reason")),
      wantsBlacklist(decision),
      modalValue(interaction, "bl_duration").trim(),
    );
    return true;
  }
  if ((id === "req:approve" || id === "req:deny") && interaction.isButton()) {
    await reviewRequest(interaction, id === "req:approve");
    return true;
  }
  if (id === "req:confirm_bl" && interaction.isButton()) {
    await confirmBlacklist(interaction);
    return true;
  }
  return true;
}

async function reviewRequest(interaction: AppInteraction, approve: boolean): Promise<void> {
  if (!interaction.isButton() || !interaction.guild || !interaction.message) return;
  if (!inChannel(interaction, settings().staffRequestsChannelId)) {
    await replyText(interaction, "Рапорт рассматривается только в своём канале.");
    return;
  }
  const actor = await actorOf(interaction);
  if (!actor || !canManageAudit(actor)) {
    await replyText(interaction, approve ? "У вас нет прав одобрять рапорты." : "У вас нет прав отклонять рапорты.");
    return;
  }
  await deferV2(interaction);
  const request = claimStaffRequest(interaction.message.id);
  if (!request) {
    const existing = getStaffRequestByMessageId(interaction.message.id);
    await replyText(interaction, existing ? `Рапорт уже обработан (статус: ${existing.status}).` : "Рапорт не найден в базе данных.");
    return;
  }
  if (!approve) {
    updateStaffRequestStatus(interaction.message.id, "rejected",interaction.user.id);
    await interaction.message.edit({
      flags: V2_FLAG,
      components: [requestCard({ ...cardFrom(request), statusText: `Отклонено ${getStaffTitle(actor, interaction.guild)}` })],
      allowedMentions: { parse: [] },
    });
    await replyText(interaction, "Рапорт отклонён.");
    return;
  }
  const target = await interaction.guild.members.fetch(request.targetId).catch(() => null);
  if (!target) {
    updateStaffRequestStatus(interaction.message.id, "pending",interaction.user.id);
    await replyText(interaction, "Сотрудник уже покинул сервер.");
    return;
  }
  const userDb = getUser(request.targetId);
  const refusal = employeeRefusal(target, userDb, false);
  if (refusal) {
    updateStaffRequestStatus(interaction.message.id, "pending",interaction.user.id);
    await replyText(interaction, refusal);
    return;
  }
  const treeBlock = commandRefusal(actor.id, target.id, canManageAudit(actor));
  if (treeBlock) {
    updateStaffRequestStatus(interaction.message.id, "pending",interaction.user.id);
    await replyText(interaction, treeBlock);
    return;
  }
  const staticId = userDb?.staticId || "Не указан";
  const oldRank = userDb?.rank || request.oldRank;
  if (request.action !== "Fire") {
    const official = canonicalRank(request.newRank);
    const rankRefusal = rankGrantRefusal(actor, request.newRank || "", interaction.guild);
    const targetRank = memberRankName(target, interaction.guild);
    const targetIndex = targetRank ? settings().ranks.indexOf(targetRank) : -1;
    const newIndex = official ? settings().ranks.indexOf(official) : -1;
    if (rankRefusal || newIndex < 0 || !official) {
      updateStaffRequestStatus(interaction.message.id, "pending",interaction.user.id);
      await replyText(interaction, rankRefusal || "Звание не из списка. Роль не выдана.");
      return;
    }
    if (request.action === "Promote" && (targetIndex < 0 || newIndex <= targetIndex)) {
      updateStaffRequestStatus(interaction.message.id, "pending",interaction.user.id);
      await replyText(interaction, "Повышение не совпадает с текущей ролью звания.");
      return;
    }
    if (request.action === "Demote" && (targetIndex < 0 || newIndex >= targetIndex)) {
      updateStaffRequestStatus(interaction.message.id, "pending",interaction.user.id);
      await replyText(interaction, "Понижение не совпадает с текущей ролью звания.");
      return;
    }
    if (request.action === "Promote") {
      const notice = promotionCooldownNotice(request.targetId, targetRank || oldRank);
      if (isPromotionCheckError(notice)) {
        updateStaffRequestStatus(interaction.message.id, "pending",interaction.user.id);
        await replyText(interaction, notice);
        return;
      }
    }
    const auditAction = request.action === "Promote" ? "Повысить" : "Понизить";
    const [issued, removed, errors] = await syncUserRolesAndNickname(target, interaction.guild, official, interaction.guild.members.me, {
      reason: discordReason(auditAction, actor.id, request.targetId),
    });
    addAuditRecord({
      action: auditAction,
      targetUserId: request.targetId,
      targetUserName: userTag(target),
      targetStaticId: staticId,
      targetRank: official,
      method: "Рапорт командира",
      reason: request.reason,
      performedById: actor.id,
      performedByName: userTag(actor),
      issuedRoles: issued.join(", "),
      removedRoles: removed.join(", "),
    });
    const submittedBy = request.submitterMention.trim() || reportAuthor(interaction);
    await postAuditContainer(interaction.guild, buildAuditContainer({
      actionVerb: request.action === "Promote" ? "повышает" : "понижает",
      performer: actor,
      target,
      staticId,
      oldRank,
      newRank: official,
      reason: request.reason,
      issuedRoles: issued.length ? issued.join(", ") : null,
      removedRoles: removed.length ? removed.join(", ") : null,
      submittedBy: submittedBy || null,
    }));
    if (userDb) addOrUpdateUser(request.targetId, userDb.nickname, staticId, official, "active");
    await refreshRoster(interaction.guild.id, interaction.guild);
    updateStaffRequestStatus(interaction.message.id, "approved",interaction.user.id);
    const word = request.action === "Promote" ? "повышен" : "понижен";
    const dmSent = await sendDm(target.user, [brief(
      "Уведомление об изменении звания",
      `Вы были **${word}** ${getStaffTitle(actor, interaction.guild)}.`,
      [
        ["Было", oldRank],
        ["Стало", official],
        ["Причина", request.reason],
      ],
    )]);
    await interaction.message.edit({
      flags: V2_FLAG,
      components: [requestCard({ ...cardFrom(request), newRank: official, statusText: `Одобрено ${getStaffTitle(actor, interaction.guild)}` })],
      allowedMentions: { parse: [] },
    });
    let done = "Сотрудник обновлён.";
    done += dmSent ? "\nЛС отправлены" : "\nЛС закрыты";
    if (errors.length) done += `\nОшибки: ${errors.join(", ")}`;
    await replyText(interaction, done);
    return;
  }
  const penalty = punitiveRefusal(actor, interaction.guild, target, request.targetId, oldRank);
  if (penalty) {
    updateStaffRequestStatus(interaction.message.id, "pending",interaction.user.id);
    await replyText(interaction, penalty);
    return;
  }
  const roleReason = discordReason("Рапорт увольнение", actor.id, request.targetId);
  const fired = settings().firedRoleId ? interaction.guild.roles.cache.get(settings().firedRoleId) : undefined;
  const [removed, errors] = await stripServiceRoles(target, interaction.guild, interaction.guild.members.me, roleReason);
  try {
    if (fired && canManageRole(interaction.guild.members.me, fired)) await target.roles.add(fired, roleReason);
    const base = plainName(target.displayName);
    const nick = `Уволен | ${base}`;
    await target.setNickname(nick.length > 32 ? `Уволен | ${base.slice(0, Math.max(32 - "Уволен | ".length, 0))}` : nick, roleReason);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  addAuditRecord({
    action: "Уволить",
    targetUserId: request.targetId,
    targetUserName: userTag(target),
    targetStaticId: staticId,
    targetRank: oldRank,
    method: "Рапорт командира",
    reason: request.reason,
    performedById: actor.id,
    performedByName: userTag(actor),
    issuedRoles: "Уволен",
    removedRoles: removed.length ? removed.join(", ") : "Нет",
  });
  if (userDb) addOrUpdateUser(request.targetId, userDb.nickname, staticId, oldRank, "fired");
  releaseUser(request.targetId);
  await refreshRoster(interaction.guild.id, interaction.guild);
  updateStaffRequestStatus(interaction.message.id, "approved",interaction.user.id);
  await interaction.message.edit({
    flags: V2_FLAG,
    components: [requestCard({
      ...cardFrom(request),
      statusText: `Одобрено ${getStaffTitle(actor, interaction.guild)}${request.wantBl ? "\nЧС не применён: нужно отдельное подтверждение" : ""}`,
      actions: request.wantBl ? "blacklist" : null,
    })],
    allowedMentions: { parse: [] },
  });
  let done = "Сотрудник уволен.";
  if (request.wantBl) done += "\nЧёрный список ждёт отдельную кнопку подтверждения.";
  const dmSent = await sendDm(target.user, [brief(
    "Уведомление об увольнении",
    `Вы были **уволены со службы** ${getStaffTitle(actor, interaction.guild)}.`,
    [["Причина", request.reason]],
  )]);
  if (errors.length) done += `\nОшибки: ${errors.join(", ")}`;
  done += dmSent ? "\nЛС отправлены" : "\nЛС закрыты";
  await replyText(interaction, done);
}

function cardFrom(request: StaffRequestRecord) {
  return {
    targetMention: request.targetMention,
    action: request.action,
    reason: request.reason,
    oldRank: request.oldRank,
    newRank: request.newRank,
    wantBl: request.wantBl,
    blDuration: request.blDuration,
    statusText: "",
    actions: null as null,
  };
}

async function confirmBlacklist(interaction: AppInteraction): Promise<void> {
  if (!interaction.isButton() || !interaction.guild || !interaction.message) return;
  if (!inChannel(interaction, settings().staffRequestsChannelId)) {
    await replyText(interaction, "Подтверждение ЧС доступно только в канале рапортов.");
    return;
  }
  const actor = await actorOf(interaction);
  if (!actor || !canManageAudit(actor)) {
    await replyText(interaction, "У вас нет прав подтверждать ЧС.");
    return;
  }
  await deferV2(interaction);
  const current = getStaffRequestByMessageId(interaction.message.id);
  if (!current || current.status !== "approved" || !current.wantBl) {
    await replyText(interaction, "ЧС по этому рапорту уже подтверждён или не запрашивался.");
    return;
  }
  const target = await interaction.guild.members.fetch(current.targetId).catch(() => null);
  const userDb = getUser(current.targetId);
  const penalty = punitiveRefusal(actor, interaction.guild, target, current.targetId, userDb?.rank || current.oldRank);
  if (penalty) {
    await replyText(interaction, penalty);
    return;
  }
  const request = consumeStaffBlacklist(interaction.message.id);
  if (!request) {
    await replyText(interaction, "ЧС по этому рапорту уже подтверждён.");
    return;
  }
  const errors = await giveBlacklist(interaction.guild, target, {
    userId: request.targetId,
    nickname: userDb?.nickname || "Неизвестно",
    staticId: userDb?.staticId || "Не указан",
    reason: request.reason || "Рапорт",
    duration: request.blDuration || "",
    addedBy: actor.user,
  });
  await interaction.message.edit({
    flags: V2_FLAG,
    components: [requestCard({
      ...cardFrom(request),
      wantBl: false,
      blDuration: "",
      statusText: `ЧС подтверждён ${getStaffTitle(actor, interaction.guild)}`,
    })],
    allowedMentions: { parse: [] },
  });
  await replyText(interaction, errors.length ? `Сотрудник внесён в чёрный список.\nОшибки: ${errors.join(", ")}` : "Сотрудник внесён в чёрный список.");
}
