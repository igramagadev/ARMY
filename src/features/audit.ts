import { ButtonStyle, TextInputStyle } from "discord.js";
import { settings } from "../config/settings.js";
import {
  addAuditRecord,
  addOrUpdateUser,
  commandRefusal,
  DatabaseCheckError,
  getLastPromotionTime,
  getUser,
  isBlacklisted,
  linkUserParent,
  releaseUser,
} from "../database/db.js";
import { checkCooldown } from "../utils/guard.js";
import { createLogger } from "../utils/logger.js";
import { logAccess } from "../utils/logger.js";
import {
  blacklistBlockMessage,
  canonicalRank,
  cleanRoleName,
  getAuditSession,
  listDepartments,
  plainName,
  isPromotionCheckError,
  promotionCooldownNotice,
  sanitizeUserText,
  setAuditSession,
} from "../utils/personnel.js";
import {
  canManageAudit,
  canManageRole,
  discordReason,
  employeeRefusal,
  getMemberRankIndex,
  getStaffTitle,
  memberDepartment,
  memberRankName,
  punitiveRefusal,
  rankGrantRefusal,
  reportSecurity,
  sendDm,
  stripServiceRoles,
  syncUserRolesAndNickname,
  userTag,
} from "../utils/roles.js";
import { buildAuditContainer, postAuditContainer } from "./auditLog.js";
import { giveBlacklist, takeBlacklist } from "./blacklist.js";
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
import {
  actionRow,
  brief,
  button,
  containerOf,
  line,
  modalOf,
  profileSection,
  screen,
  spread,
  stringSelect,
  text,
  userSelect,
  V2_FLAG,
  type ContainerPart,
} from "../utils/ui.js";

const logger = createLogger("bot.audit");

function auditChannelError(interaction: AppInteraction): string | null {
  if (!inChannel(interaction, settings().auditPanelChannelId)) return "Кадровый аудит доступен только в канале панели.";
  return null;
}

function sessionRanks(session: Record<string, unknown>): string[] {
  const value = session.valid_ranks;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

async function refreshRoster(guild: NonNullable<AppInteraction["guild"]>): Promise<void> {
  const { updateCppsRoster } = await import("../utils/roster.js");
  void updateCppsRoster(guild).catch((error: unknown) => logger.exception("Не удалось обновить состав ЦППС", error));
}

async function openUserPick(interaction: AppInteraction, customId: string, prompt: string): Promise<void> {
  await deferV2(interaction);
  await interaction.editReply({
    components: [screen(`### Кадровый аудит\n${prompt}`, userSelect(customId, "Выберите сотрудника..."))],
    flags: V2_FLAG,
  });
}

export async function handleAuditInteraction(interaction: AppInteraction): Promise<boolean> {
  const id = interaction.customId;
  const known = id === "panel:audit:open"
    || id === "audit_action_select"
    || id.startsWith("audit:")
    || id === "audit_select_department_persistent"
    || id.startsWith("modal:audit")
    || id === "modal:blacklist_add"
    || id === "modal:blacklist_remove";
  if (!known) return false;

  if (id === "panel:audit:open" && interaction.isButton()) {
    if (!inChannel(interaction, settings().auditPanelChannelId)) {
      await replyText(interaction, "Кадровый аудит доступен только в канале панели.");
      return true;
    }
    const actor = await actorOf(interaction);
    if (!actor || !canManageAudit(actor)) {
      await replyText(interaction, "У вас нет прав для кадрового аудита.");
      return true;
    }
    const wait = checkCooldown(interaction.user.id, "panel:audit", settings().buttonCooldownSeconds);
    if (wait != null) {
      await replyText(interaction, `Подождите ${wait.toFixed(1)} сек. перед повторным нажатием.`);
      return true;
    }
    await replyV2(interaction, screen(
      "### Кадровый аудит\nВыберите действие: принять, уволить, повысить, понизить, перевести или чёрный список.",
      stringSelect("audit_action_select", "Выберите действие кадрового аудита...", [
        { label: "Принять", value: "Accept", description: "Оформление нового сотрудника" },
        { label: "Уволить", value: "Dismiss", description: "Увольнение сотрудника" },
        { label: "Понизить в звании", value: "Demote", description: "Понижение в звании" },
        { label: "Повысить в звании", value: "Promote", description: "Повышение в звании" },
        { label: "Перевести", value: "Transfer", description: "Перевод в другой отдел" },
        { label: "Занести в ЧС", value: "BlacklistAdd", description: "Внесение в чёрный список" },
        { label: "Вынести из ЧС", value: "BlacklistRemove", description: "Вынесение из чёрного списка" },
      ]),
    ));
    return true;
  }

  if (id === "audit_action_select" && interaction.isStringSelectMenu()) {
    const actor = await actorOf(interaction);
    if (!actor || !canManageAudit(actor)) {
      logAccess("audit_menu", interaction.user.id, false);
      await replyText(interaction, "Недостаточно прав.");
      return true;
    }
    const channelError = auditChannelError(interaction);
    if (channelError) {
      await replyText(interaction, channelError);
      return true;
    }
    const selected = interaction.values[0];
    if (selected === "BlacklistAdd") {
      await showModal(interaction, modalOf("modal:blacklist_add", "Внесение в ЧС", [
        { customId: "target_id", label: "Discord ID пользователя", required: true, maxLength: 25 },
        { customId: "reason", label: "Причина занесения", required: true, maxLength: 150 },
        { customId: "duration", label: "Срок ЧС", required: false, placeholder: "Например: 15 дней, 2 месяца, навсегда", maxLength: 50 },
        { customId: "static_id", label: "Static ID (Если известен)", required: false, maxLength: 20 },
        { customId: "nickname", label: "Никнейм (Если известен)", required: false, maxLength: 50 },
      ]));
      return true;
    }
    if (selected === "BlacklistRemove") {
      await showModal(interaction, modalOf("modal:blacklist_remove", "Вынесение из ЧС", [
        { customId: "target_id", label: "Discord ID пользователя", required: true, maxLength: 25 },
        { customId: "reason", label: "Причина вынесения", required: true, maxLength: 150 },
      ]));
      return true;
    }
    const prompts: Record<string, [string, string]> = {
      Accept: ["audit:select_user_accept", "Выберите пользователя для принятия на службу:"],
      Dismiss: ["audit:select_user_dismiss", "Выберите сотрудника для увольнения:"],
      Demote: ["audit:select_user_demote", "Выберите сотрудника для понижения в звании:"],
      Promote: ["audit:select_user_promote", "Выберите сотрудника для повышения в звании:"],
      Transfer: ["audit:select_user_transfer", "Выберите сотрудника для перевода:"],
    };
    const prompt = selected ? prompts[selected] : undefined;
    if (prompt) await openUserPick(interaction, prompt[0], prompt[1]);
    return true;
  }

  if (id === "audit:select_user_accept" && interaction.isUserSelectMenu()) await onAcceptUser(interaction);
  else if (id === "audit:select_user_dismiss" && interaction.isUserSelectMenu()) await onDismissUser(interaction);
  else if (id === "audit:select_user_demote" && interaction.isUserSelectMenu()) await onDemoteUser(interaction);
  else if (id === "audit:select_user_promote" && interaction.isUserSelectMenu()) await onPromoteUser(interaction);
  else if (id === "audit:select_user_transfer" && interaction.isUserSelectMenu()) await onTransferUser(interaction);
  else if (id === "audit:demote_confirm" || id === "audit:promote_confirm") await onConfirm(interaction, id.includes("promote") ? "Promote" : "Demote");
  else if (id === "audit:demote_cancel" || id === "audit:promote_cancel") {
    if (interaction.isButton()) {
      await interaction.update({ components: [containerOf(text("Действие отменено."))], flags: V2_FLAG });
    }
  } else if (id === "audit:select_rank_Promote" || id === "audit:select_rank_Demote") await onRank(interaction);
  else if (id === "audit_select_department_persistent") await onDepartment(interaction);
  else if (id === "modal:audit_accept") await onAcceptModal(interaction);
  else if (id === "modal:audit_dismiss") await onDismissModal(interaction);
  else if (id === "modal:audit_rank") await onRankModal(interaction);
  else if (id === "modal:audit_transfer") await onTransferModal(interaction);
  else if (id === "modal:blacklist_add") await onBlacklistAdd(interaction);
  else if (id === "modal:blacklist_remove") await onBlacklistRemove(interaction);
  return true;
}

async function onAcceptUser(interaction: AppInteraction): Promise<void> {
  if (!interaction.isUserSelectMenu() || !interaction.guild) return;
  const actor = await actorOf(interaction);
  const target = interaction.users.first();
  if (!actor || !target) return;
  if (!canManageAudit(actor)) {
    await replyText(interaction, "Недостаточно прав. ");
    return;
  }
  if (actor.id === target.id) {
    await replyText(interaction, "Нельзя принимать самого себя.");
    return;
  }
  setAuditSession(actor.id, interaction.guild.id, { target_id: target.id, action: "Accept" });
  await showModal(interaction, modalOf("modal:audit_accept", "Принятие сотрудника", [
    { customId: "static_id", label: "Static ID", required: true, maxLength: 50 },
    { customId: "method", label: "Способ принятия", placeholder: "Например: Собеседование", required: true, maxLength: 50 },
    { customId: "rank", label: "Звание", placeholder: "Например: Рядовой", required: true, maxLength: 50 },
    { customId: "reason", label: "Комментарий (необязательно)", required: false, maxLength: 100 },
  ]));
}

async function onAcceptModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild) return;
  await deferV2(interaction);
  const actor = await actorOf(interaction);
  const session = actor ? getAuditSession(actor.id, interaction.guild.id) : null;
  if (!actor || !session) {
    await replyText(interaction, !actor ? "Недостаточно прав." : "Сессия истекла.");
    return;
  }
  if (!canManageAudit(actor)) {
    await replyText(interaction, "Недостаточно прав.");
    return;
  }
  const channelError = auditChannelError(interaction);
  if (channelError) {
    await replyText(interaction, channelError);
    return;
  }
  const targetId = String(session.target_id ?? "");
  if (actor.id === targetId) {
    await replyText(interaction, "Нельзя принимать самого себя.");
    return;
  }
  const rankInput = modalValue(interaction, "rank").trim();
  const refusal = rankGrantRefusal(actor, rankInput, interaction.guild);
  if (refusal) {
    await replyText(interaction, refusal);
    return;
  }
  const rank = canonicalRank(rankInput);
  if (!rank) {
    await replyText(interaction, "Звание не из списка. Роль не выдана.");
    return;
  }
  const target = await interaction.guild.members.fetch(targetId).catch(() => null);
  if (!target) {
    await replyText(interaction, "Сотрудник не найден.");
    return;
  }
  const treeBlock = commandRefusal(actor.id, target.id, canManageAudit(actor));
  if (treeBlock) {
    await replyText(interaction, treeBlock);
    return;
  }
  const blocked = blacklistBlockMessage(targetId);
  if (blocked) {
    await replyText(interaction, blocked);
    return;
  }
  const userDb = getUser(targetId);
  if (userDb?.status === "active") {
    await replyText(interaction, "Данный сотрудник уже трудоустроен!");
    return;
  }
  if (!linkUserParent(target.id, actor.id)) {
    await replyText(interaction, "Не удалось записать подчинение. Принятие остановлено.");
    return;
  }
  const staticId = modalValue(interaction, "static_id").trim();
  const method = modalValue(interaction, "method").trim();
  const reason = modalValue(interaction, "reason").trim();
  const [issued, , errors] = await syncUserRolesAndNickname(target, interaction.guild, rank, interaction.guild.members.me, {
    reason: discordReason("Принять", actor.id, target.id),
  });
  if (!addAuditRecord({
    action: "Принять",
    targetUserId: target.id,
    targetUserName: userTag(target),
    targetStaticId: staticId,
    targetRank: rank,
    method,
    reason,
    performedById: actor.id,
    performedByName: userTag(actor),
    issuedRoles: issued.length ? issued.join(", ") : "Нет",
    removedRoles: "Нет",
  })) errors.push("Запись аудита не сохранена");
  addOrUpdateUser(target.id, target.displayName, staticId, rank, "active");
  if (!linkUserParent(target.id, actor.id)) errors.push("Не удалось записать подчинение");
  const auditReason = reason ? `${method} (${reason})` : method;
  await postAuditContainer(interaction.guild, buildAuditContainer({
    actionVerb: "принимает",
    performer: actor,
    target,
    staticId,
    newRank: rank,
    reason: auditReason,
    issuedRoles: issued.length ? issued.join(", ") : null,
  }));
  const staffTitle = getStaffTitle(actor, interaction.guild);
  const dmSent = await sendDm(target.user, [brief(
    "Уведомление о принятии на службу",
    `Вы были **приняты на службу** в ВС РФ ${staffTitle}.`,
    [
      ["Static ID", staticId],
      ["Звание", rank],
      ["Способ принятия", method],
      ["Выданные роли", issued.join(", ") || "Нет"],
    ],
  )]);
  await refreshRoster(interaction.guild);
  let response = `${target.toString()} принят!`;
  if (issued.length) response += `\nРоли: ${issued.join(", ")}`;
  if (errors.length) response += `\nОшибки: ${errors.join(", ")}`;
  response += `\n${dmSent ? "ЛС отправлены" : "ЛС закрыты"}`;
  await replyText(interaction, response);
}

async function onDismissUser(interaction: AppInteraction): Promise<void> {
  if (!interaction.isUserSelectMenu() || !interaction.guild) return;
  const actor = await actorOf(interaction);
  const picked = await targetMember(interaction);
  if (!actor || !picked) return;
  if (!canManageAudit(actor)) {
    await replyText(interaction, "Недостаточно прав. ");
    return;
  }
  if (actor.id === picked.id) {
    await replyText(interaction, "Нельзя уволить самого себя.");
    return;
  }
  const userDb = getUser(picked.id);
  if (userDb?.status === "fired") {
    await replyText(interaction, "Этот сотрудник уже уволен.");
    return;
  }
  if (settings().baseRoleId && !picked.roles.cache.has(settings().baseRoleId)) {
    await replyText(interaction, "Пользователь не является сотрудником (отсутствует базовая роль).");
    return;
  }
  setAuditSession(actor.id, interaction.guild.id, { target_id: picked.id, action: "Dismiss" });
  await showModal(interaction, modalOf("modal:audit_dismiss", "Увольнение сотрудника", [
    { customId: "reason", label: "Причина / Рапорт", required: true, maxLength: 500, style: TextInputStyle.Paragraph },
    { customId: "bl_decision", label: "Занести в ЧС? (Да / Нет)", required: true, maxLength: 10 },
    { customId: "bl_duration", label: "Срок ЧС (если Да)", required: false, placeholder: "Например: 15 дней, 2 месяца, навсегда", maxLength: 50 },
  ]));
}

async function onDismissModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild) return;
  await deferV2(interaction);
  const actor = await actorOf(interaction);
  const session = actor ? getAuditSession(actor.id, interaction.guild.id) : null;
  if (!actor || !session) {
    await replyText(interaction, "Сессия истекла.");
    return;
  }
  if (!canManageAudit(actor)) {
    await replyText(interaction, "Недостаточно прав.");
    return;
  }
  const channelError = auditChannelError(interaction);
  if (channelError) {
    await replyText(interaction, channelError);
    return;
  }
  const targetId = String(session.target_id ?? "");
  if (actor.id === targetId) {
    await replyText(interaction, "Нельзя уволить самого себя.");
    return;
  }
  const target = await interaction.guild.members.fetch(targetId).catch(() => null);
  if (!target) {
    await replyText(interaction, "Сотрудник не найден.");
    return;
  }
  const treeBlock = commandRefusal(actor.id, target.id, canManageAudit(actor));
  if (treeBlock) {
    await replyText(interaction, treeBlock);
    return;
  }
  const userDb = getUser(targetId);
  const penalty = punitiveRefusal(actor, interaction.guild, target, target.id, userDb?.rank);
  if (penalty) {
    await replyText(interaction, penalty);
    return;
  }
  const reason = modalValue(interaction, "reason").trim();
  let staticId = userDb?.staticId || "Не указан";
  const typedStatic = modalValue(interaction, "static_id").trim();
  if (typedStatic && userDb) {
    staticId = typedStatic;
    addOrUpdateUser(targetId, userDb.nickname, staticId, userDb.rank, userDb.status);
  }
  const roleReason = discordReason("Уволить", actor.id, target.id);
  const [removed, errors] = await stripServiceRoles(target, interaction.guild, interaction.guild.members.me, roleReason);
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
  const base = plainName(userDb?.nickname && !["Не указан", ""].includes(userDb.nickname) ? userDb.nickname : target.displayName);
  const nick = `Уволен | ${base}`;
  try {
    await target.setNickname(nick.length > 32 ? `Уволен | ${base.slice(0, Math.max(32 - "Уволен | ".length, 0))}` : nick, roleReason);
  } catch (error) {
    errors.push(`Ошибка изменения ника: ${error instanceof Error ? error.message : String(error)}`);
  }
  addAuditRecord({
    action: "Уволить",
    targetUserId: target.id,
    targetUserName: userTag(target),
    targetStaticId: staticId,
    reason,
    performedById: actor.id,
    performedByName: userTag(actor),
    issuedRoles: issued.length ? issued.join(", ") : "Нет",
    removedRoles: removed.length ? removed.join(", ") : "Нет",
  });
  releaseUser(target.id);
  if (["да", "yes", "д", "y", "+"].includes(modalValue(interaction, "bl_decision").trim().toLocaleLowerCase("ru"))) {
    errors.push(...await giveBlacklist(interaction.guild, target, {
      userId: target.id,
      nickname: base,
      staticId,
      reason,
      duration: modalValue(interaction, "bl_duration").trim(),
      addedBy: actor.user,
    }));
  }
  await postAuditContainer(interaction.guild, buildAuditContainer({
    actionVerb: "увольняет",
    performer: actor,
    target,
    staticId,
    reason,
    removedRoles: removed.length ? removed.join(", ") : null,
  }));
  const dmSent = await sendDm(target.user, [brief(
    "Уведомление об увольнении",
    `Вы были **уволены со службы** ${getStaffTitle(actor, interaction.guild)}.`,
    [["Причина", reason]],
  )]);
  await refreshRoster(interaction.guild);
  let response = `${target.toString()} уволен!\n`;
  if (removed.length) response += `Снято: ${removed.join(", ")}\n`;
  if (errors.length) response += `Ошибки: ${errors.join(", ")}\n`;
  response += dmSent ? "ЛС отправлены" : "ЛС закрыты";
  await replyText(interaction, response);
}

async function onDemoteUser(interaction: AppInteraction): Promise<void> {
  if (!interaction.isUserSelectMenu() || !interaction.guild) return;
  const actor = await actorOf(interaction);
  const target = await targetMember(interaction);
  if (!actor || !target) return;
  if (!canManageAudit(actor)) {
    await replyText(interaction, "Недостаточно прав. ");
    return;
  }
  if (actor.id === target.id) {
    await replyText(interaction, "Нельзя понижать самого себя.");
    return;
  }
  const userDb = getUser(target.id);
  if (!userDb) {
    await replyText(interaction, "Пользователь не найден в базе данных.");
    return;
  }
  if (userDb.status === "fired") {
    await replyText(interaction, "Этот сотрудник уволен. Дальнейшие кадровые действия невозможны.");
    return;
  }
  if (settings().baseRoleId && !target.roles.cache.has(settings().baseRoleId)) {
    await replyText(interaction, "Пользователь не является сотрудником (отсутствует базовая роль).");
    return;
  }
  const currentRank = memberRankName(target, interaction.guild) || "Не указано";
  const index = settings().ranks.indexOf(currentRank);
  if (index <= 0) {
    await replyText(interaction, `Невозможно понизить сотрудника со званием '${currentRank}'.`);
    return;
  }
  const staticId = userDb.staticId || "Не указан";
  const valid = settings().ranks.slice(0, index);
  const needsStatic = ["Не указан", ""].includes(staticId);
  setAuditSession(actor.id, interaction.guild.id, {
    target_id: target.id,
    action: "Demote",
    old_rank: currentRank,
    static_id: staticId,
    valid_ranks: valid,
    needs_static: needsStatic,
  });
  const joined = target.joinedAt ? `<t:${Math.floor(target.joinedAt.getTime() / 1000)}:D>` : "—";
  await replyV2(interaction, containerOf(
    text("# Понижение"),
    profileSection(`**Сотрудник:** ${target.toString()}\n\`${userTag(target)}\``, target.displayAvatarURL({ size: 256 })),
    line(),
    ...spread([
      ["Никнейм", userDb.nickname || target.displayName],
      ["Статик", `\`${staticId}\``],
      ["Текущее звание", currentRank],
      ["На сервере с", joined],
    ]),
    line(),
    text("Вы уверены, что хотите **понизить** этого сотрудника? Дальше нужно выбрать новое звание."),
    line("large"),
    actionRow(
      button("audit:demote_confirm", "Продолжить", ButtonStyle.Success),
      button("audit:demote_cancel", "Отмена", ButtonStyle.Danger),
    ),
  ));
}

async function onPromoteUser(interaction: AppInteraction): Promise<void> {
  if (!interaction.isUserSelectMenu() || !interaction.guild) return;
  const actor = await actorOf(interaction);
  const target = await targetMember(interaction);
  if (!actor || !target) return;
  if (!canManageAudit(actor)) {
    await replyText(interaction, "Недостаточно прав. ");
    return;
  }
  if (actor.id === target.id) {
    await replyText(interaction, "Нельзя повышать самого себя.");
    return;
  }
  const userDb = getUser(target.id);
  const refusal = employeeRefusal(target, userDb, false);
  if (refusal) {
    await replyText(interaction, refusal);
    return;
  }
  const currentRank = memberRankName(target, interaction.guild) || "Не указано";
  const targetIndex = settings().ranks.indexOf(currentRank);
  if (targetIndex < 0) {
    await replyText(interaction, "У сотрудника нет роли звания. Повышение недоступно.");
    return;
  }
  const performerIndex = getMemberRankIndex(actor, interaction.guild);
  if (performerIndex === -1) {
    await replyText(interaction, "Не удалось определить ваше звание. Повышение недоступно.");
    return;
  }
  if (targetIndex >= performerIndex) {
    await replyText(interaction, `Вы не можете повысить сотрудника, так как его звание (${currentRank}) выше или равно вашему.`);
    return;
  }
  const valid = settings().ranks.slice(targetIndex + 1, performerIndex + 1);
  if (valid.length === 0) {
    await replyText(interaction, "Нет доступных званий для повышения.");
    return;
  }
  let lastPromo: Date | null = null;
  try {
    lastPromo = getLastPromotionTime(target.id);
  } catch (error) {
    if (error instanceof DatabaseCheckError) {
      await replyText(interaction, "Не удалось проверить кулдаун повышения. Действие остановлено.");
      return;
    }
    throw error;
  }
  const notice = promotionCooldownNotice(target.id, currentRank);
  if (isPromotionCheckError(notice)) {
    await replyText(interaction, notice);
    return;
  }
  const staticId = userDb?.staticId || "Не указан";
  const needsStatic = ["Не указан", ""].includes(staticId);
  setAuditSession(actor.id, interaction.guild.id, {
    target_id: target.id,
    action: "Promote",
    old_rank: currentRank,
    static_id: staticId,
    valid_ranks: valid,
    needs_static: needsStatic,
  });
  const lastText = lastPromo ? `<t:${Math.floor(lastPromo.getTime() / 1000)}:f>` : "—";
  const joined = target.joinedAt ? `<t:${Math.floor(target.joinedAt.getTime() / 1000)}:D>` : "—";
  const promoteParts: ContainerPart[] = [
    text("# Повышение"),
    profileSection(`**Сотрудник:** ${target.toString()}\n\`${userTag(target)}\``, target.displayAvatarURL({ size: 256 })),
    line(),
    ...spread([
      ["Никнейм", userDb?.nickname || target.displayName],
      ["Статик", `\`${staticId}\``],
      ["Текущее звание", currentRank],
      ["Последнее повышение", lastText],
      ["На сервере с", joined],
    ]),
  ];
  if (notice) promoteParts.push(line(), text(notice.replace(/^### Кулдаун\n/, "**Кулдаун.** ")));
  promoteParts.push(
    line(),
    text("Вы уверены, что хотите **повысить** этого сотрудника? Дальше нужно выбрать новое звание."),
    line("large"),
    actionRow(
      button("audit:promote_confirm", "Продолжить", ButtonStyle.Success),
      button("audit:promote_cancel", "Отмена", ButtonStyle.Danger),
    ),
  );
  await replyV2(interaction, containerOf(...promoteParts));
}

async function onConfirm(interaction: AppInteraction, action: "Promote" | "Demote"): Promise<void> {
  if (!interaction.isButton() || !interaction.guild || !interaction.message) return;
  const session = getAuditSession(interaction.user.id, interaction.guild.id);
  if (!session) {
    await replyText(interaction, "Сессия истекла. Начните выбор заново.");
    return;
  }
  const valid = sessionRanks(session);
  const needsStatic = Boolean(session.needs_static);
  let prompt = action === "Promote" ? "### Выберите новое звание" : "Выберите звание для понижения:";
  if (action === "Promote") {
    const notice = promotionCooldownNotice(String(session.target_id ?? ""), String(session.old_rank ?? ""));
    if (isPromotionCheckError(notice)) {
      await replyText(interaction, notice);
      return;
    }
    if (notice) prompt = `${prompt}\n\n${notice.replace(/^### Кулдаун\n/, "**Кулдаун.** ")}`;
  }
  await interaction.update({
    components: [screen(
      prompt.startsWith("###") ? prompt : `### Звание\n${prompt}`,
      stringSelect(`audit:select_rank_${action}`, "Выберите звание...", valid.map((rank) => ({ label: rank, value: rank }))),
    )],
    flags: V2_FLAG,
  });
  void needsStatic;
}

async function onRank(interaction: AppInteraction): Promise<void> {
  if (!interaction.isStringSelectMenu() || !interaction.guild) return;
  const session = getAuditSession(interaction.user.id, interaction.guild.id);
  if (session) session.new_rank = interaction.values[0] ?? "";
  const needsStatic = Boolean(session?.needs_static);
  const fields = [];
  if (needsStatic) {
    fields.push({ customId: "static_id", label: "Static ID", placeholder: "Пример: 123456", required: true, maxLength: 20 });
  }
  fields.push({ customId: "reason", label: "Причина / Рапорт", required: true, maxLength: 500, style: TextInputStyle.Paragraph });
  const title = interaction.customId.endsWith("Promote") ? "Повышение" : "Понижение";
  await showModal(interaction, modalOf("modal:audit_rank", title, fields));
}

async function onRankModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild) return;
  await deferV2(interaction);
  const actor = await actorOf(interaction);
  const session = actor ? getAuditSession(actor.id, interaction.guild.id) : null;
  if (!actor || !session) {
    await replyText(interaction, "Сессия истекла или не найдена. Начните выбор заново.");
    return;
  }
  if (!canManageAudit(actor)) {
    await replyText(interaction, "Недостаточно прав.");
    return;
  }
  const channelError = auditChannelError(interaction);
  if (channelError) {
    await replyText(interaction, channelError);
    return;
  }
  const targetId = String(session.target_id ?? "");
  if (actor.id === targetId) {
    await replyText(interaction, "Нельзя менять звание самому себе.");
    return;
  }
  const newRank = canonicalRank(String(session.new_rank ?? ""));
  if (!newRank) {
    await replyText(interaction, "Звание не из списка. Роль не выдана.");
    return;
  }
  const refusal = rankGrantRefusal(actor, newRank, interaction.guild);
  if (refusal) {
    await replyText(interaction, refusal);
    return;
  }
  const typedStatic = modalValue(interaction, "static_id").trim();
  if (typedStatic) {
    session.static_id = typedStatic;
    const stored = getUser(targetId);
    if (stored) addOrUpdateUser(targetId, stored.nickname, typedStatic, stored.rank, stored.status);
  }
  const action = String(session.action ?? "");
  const staticId = String(session.static_id ?? "Не указан");
  const oldRank = String(session.old_rank ?? "");
  const target = await interaction.guild.members.fetch(targetId).catch(() => null);
  if (!target) {
    await replyText(interaction, "Сотрудник не найден.");
    return;
  }
  const treeBlock = commandRefusal(actor.id, target.id, canManageAudit(actor));
  if (treeBlock) {
    await replyText(interaction, treeBlock);
    return;
  }
  const targetRank = memberRankName(target, interaction.guild);
  const targetIndex = targetRank ? settings().ranks.indexOf(targetRank) : -1;
  const newIndex = settings().ranks.indexOf(newRank);
  if (action === "Promote" && (targetIndex < 0 || newIndex <= targetIndex)) {
    await replyText(interaction, "Повышение не совпадает с текущей ролью звания.");
    return;
  }
  if (action === "Promote") {
    const notice = promotionCooldownNotice(target.id, oldRank);
    if (isPromotionCheckError(notice)) {
      await replyText(interaction, notice);
      return;
    }
  }
  if (action === "Demote" && (targetIndex < 0 || newIndex >= targetIndex)) {
    await replyText(interaction, "Понижение не совпадает с текущей ролью звания.");
    return;
  }
  const reason = modalValue(interaction, "reason").trim();
  const [issued, removed, errors] = await syncUserRolesAndNickname(target, interaction.guild, newRank, interaction.guild.members.me, {
    reason: discordReason("Звание", actor.id, target.id),
  });
  const auditAction = action === "Promote" ? "Повысить" : "Понизить";
  addAuditRecord({
    action: auditAction,
    targetUserId: target.id,
    targetUserName: userTag(target),
    targetStaticId: staticId,
    targetRank: newRank,
    reason: `С ${oldRank} на ${newRank}. ${reason}`,
    performedById: actor.id,
    performedByName: userTag(actor),
    issuedRoles: issued.length ? issued.join(", ") : "Нет",
    removedRoles: removed.length ? removed.join(", ") : "Нет",
  });
  const stored = getUser(target.id);
  if (stored) addOrUpdateUser(target.id, stored.nickname, stored.staticId, newRank, "active");
  await postAuditContainer(interaction.guild, buildAuditContainer({
    actionVerb: action === "Promote" ? "повышает" : "понижает",
    performer: actor,
    target,
    staticId,
    oldRank,
    newRank,
    reason,
    issuedRoles: issued.length ? issued.join(", ") : null,
    removedRoles: removed.length ? removed.join(", ") : null,
  }));
  logger.info(`КАДРОВЫЙ АУДИТ | ${auditAction.toUpperCase()} | Сотрудник: ${userTag(target)} (ID: ${target.id}) | Static ID: ${staticId} | С ${oldRank} на ${newRank} | Причина: ${reason} | Снял: ${removed.join(", ")} | Выдал: ${issued.join(", ")} | Выполнил: ${userTag(actor)} (ID: ${actor.id})`);
  await refreshRoster(interaction.guild);
  const word = action === "Promote" ? "повышен" : "понижен";
  await sendDm(target.user, [brief(
    "Уведомление об изменении звания",
    `Вы были **${word}** ${getStaffTitle(actor, interaction.guild)}.`,
    [
      ["Было", oldRank],
      ["Стало", newRank],
      ["Причина", reason],
    ],
  )]);
  let response = `${target.toString()}: ${oldRank} → ${newRank}`;
  if (errors.length) response += `\nОшибки: ${errors.join(", ")}`;
  await replyText(interaction, response);
}

async function onTransferUser(interaction: AppInteraction): Promise<void> {
  if (!interaction.isUserSelectMenu() || !interaction.guild) return;
  await deferV2(interaction);
  const actor = await actorOf(interaction);
  const target = await targetMember(interaction);
  if (!actor || !target) return;
  if (!canManageAudit(actor)) {
    await replyText(interaction, "Недостаточно прав. ");
    return;
  }
  if (actor.id === target.id) {
    await replyText(interaction, "Нельзя переводить самого себя.");
    return;
  }
  const stored = getUser(target.id);
  if (!stored) {
    await replyText(interaction, "Пользователь не найден в БД.");
    return;
  }
  const currentRank = memberRankName(target, interaction.guild);
  const currentIndex = currentRank ? settings().ranks.indexOf(currentRank) : -1;
  const sergeantIndex = settings().ranks.indexOf("Сержант");
  if (currentIndex < 0 || (sergeantIndex >= 0 && currentIndex < sergeantIndex)) {
    await replyText(interaction, "Подразделение назначается с звания сержант. До этого сотрудник остаётся курсантом.");
    return;
  }
  const currentDept = memberDepartment(target, interaction.guild);
  setAuditSession(actor.id, interaction.guild.id, {
    target_id: target.id,
    action: "Transfer",
    static_id: stored.staticId,
    old_department: currentDept,
    old_rank: stored.rank,
  });
  const options = listDepartments().map((dept) => ({ label: dept, value: dept }));
  if (options.length === 0) {
    await replyText(interaction, "Нет доступных отделов для перевода.");
    return;
  }
  await interaction.editReply({
    components: [containerOf(
      text("# Перевод"),
      text(`**Сотрудник:** ${target.toString()}`),
      line(),
      ...spread([
        ["Static ID", stored.staticId],
        ["Текущий отдел", currentDept],
        ["Звание", stored.rank || "не указано"],
      ]),
      line(),
      text("Выберите новый отдел для перевода."),
      actionRow(stringSelect("audit_select_department_persistent", "Выберите новый отдел...", options)),
    )],
    flags: V2_FLAG,
  });
}

async function onDepartment(interaction: AppInteraction): Promise<void> {
  if (!interaction.isStringSelectMenu() || !interaction.guild) return;
  const actor = await actorOf(interaction);
  if (!actor || !canManageAudit(actor)) {
    await replyText(interaction, "Недостаточно прав.");
    return;
  }
  const channelError = auditChannelError(interaction);
  if (channelError) {
    await replyText(interaction, channelError);
    return;
  }
  const session = getAuditSession(actor.id, interaction.guild.id);
  if (!session) {
    await replyText(interaction, "Сессия истекла.");
    return;
  }
  const selected = interaction.values[0] ?? "";
  if (selected === session.old_department) {
    await replyText(interaction, `Сотрудник уже состоит в ${selected}! Выберите другой отдел.`);
    return;
  }
  session.new_department = selected;
  const needsStatic = ["Не указан", ""].includes(String(session.static_id ?? ""));
  const fields = [];
  if (needsStatic) fields.push({ customId: "static_id", label: "Static ID", placeholder: "Например: 123456", required: true, maxLength: 20 });
  fields.push({ customId: "reason", label: "Причина перевода", required: true, maxLength: 500, style: TextInputStyle.Paragraph });
  await showModal(interaction, modalOf("modal:audit_transfer", "Перевод сотрудника", fields));
}

async function onTransferModal(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild) return;
  await deferV2(interaction);
  const actor = await actorOf(interaction);
  const session = actor ? getAuditSession(actor.id, interaction.guild.id) : null;
  if (!actor || !session) {
    await replyText(interaction, "Сессия истекла.");
    return;
  }
  if (!canManageAudit(actor)) {
    await replyText(interaction, "Недостаточно прав.");
    return;
  }
  const channelError = auditChannelError(interaction);
  if (channelError) {
    await replyText(interaction, channelError);
    return;
  }
  const targetId = String(session.target_id ?? "");
  if (actor.id === targetId) {
    await replyText(interaction, "Нельзя переводить самого себя.");
    return;
  }
  const typedStatic = modalValue(interaction, "static_id").trim();
  if (typedStatic) {
    session.static_id = typedStatic;
    const stored = getUser(targetId);
    if (stored) addOrUpdateUser(targetId, stored.nickname, typedStatic, stored.rank, stored.status);
  }
  const staticId = String(session.static_id ?? "");
  const oldDept = String(session.old_department ?? "");
  const newDept = String(session.new_department ?? "");
  if (!listDepartments().includes(newDept)) {
    await replyText(interaction, "Такого отдела нет.");
    return;
  }
  const target = await interaction.guild.members.fetch(targetId).catch(() => null);
  if (!target) {
    await replyText(interaction, "Сотрудник не найден.");
    return;
  }
  const treeBlock = commandRefusal(actor.id, target.id, canManageAudit(actor));
  if (treeBlock) {
    await replyText(interaction, treeBlock);
    return;
  }
  const oldRank = memberRankName(target, interaction.guild);
  if (!oldRank) {
    await replyText(interaction, "У сотрудника нет роли звания. Перевод остановлен.");
    return;
  }
  const reason = modalValue(interaction, "reason").trim();
  const [issued, removed, errors] = await syncUserRolesAndNickname(target, interaction.guild, oldRank, interaction.guild.members.me, {
    overrideDept: newDept,
    reason: discordReason("Перевод", actor.id, target.id),
  });
  addAuditRecord({
    action: "Перевод",
    targetUserId: target.id,
    targetUserName: userTag(target),
    targetStaticId: staticId,
    targetPosition: newDept,
    reason: `Из ${oldDept} в ${newDept}. ${reason}`,
    performedById: actor.id,
    performedByName: userTag(actor),
    issuedRoles: issued.length ? issued.join(", ") : "Нет",
    removedRoles: removed.length ? removed.join(", ") : "Нет",
  });
  await postAuditContainer(interaction.guild, buildAuditContainer({
    actionVerb: "переводит",
    performer: actor,
    target,
    staticId,
    oldDepartment: oldDept,
    newDepartment: newDept,
    reason,
    issuedRoles: issued.length ? issued.join(", ") : null,
    removedRoles: removed.length ? removed.join(", ") : null,
  }));
  await sendDm(target.user, [brief(
    "Уведомление о переводе",
    `Вы были **переведены** ${getStaffTitle(actor, interaction.guild)}.`,
    [
      ["Из отдела", oldDept],
      ["В отдел", newDept],
      ["Причина", reason],
    ],
  )]);
  logger.info(`ПЕРЕВОД | Сотрудник: ${userTag(target)} (ID: ${target.id}) | Static ID: ${staticId} | Из: ${oldDept} | В: ${newDept} | Причина: ${reason} | Выполнил: ${userTag(actor)} (ID: ${actor.id})`);
  let response = `${target.toString()}: ${oldDept} → ${newDept}`;
  if (errors.length) response += `\nОшибки: ${errors.join(", ")}`;
  await replyText(interaction, response);
}

async function onBlacklistAdd(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild) return;
  await deferV2(interaction);
  const actor = await actorOf(interaction);
  if (!actor || !canManageAudit(actor)) {
    logAccess("blacklist_add", interaction.user.id, false);
    await replyText(interaction, "Недостаточно прав.");
    return;
  }
  const channelError = auditChannelError(interaction);
  if (channelError) {
    await replyText(interaction, channelError);
    return;
  }
  const rawId = modalValue(interaction, "target_id").trim();
  if (!/^\d+$/.test(rawId) || rawId === "0") {
    await replyText(interaction, "Неверный формат Discord ID.");
    return;
  }
  const reason = sanitizeUserText(modalValue(interaction, "reason"));
  const duration = sanitizeUserText(modalValue(interaction, "duration"));
  const staticId = sanitizeUserText(modalValue(interaction, "static_id")) || "Не указан";
  let nickname = sanitizeUserText(modalValue(interaction, "nickname"));
  const member = await interaction.guild.members.fetch(rawId).catch(() => null);
  const userDb = getUser(rawId);
  if (!member && !userDb) {
    await replyText(interaction, "Пользователь не найден на сервере и в кадровой базе.");
    return;
  }
  const penalty = punitiveRefusal(actor, interaction.guild, member, rawId, userDb?.rank);
  if (penalty) {
    await reportSecurity(interaction.guild, `Отказ ЧС: actor=${actor.id} target=${rawId}`);
    await replyText(interaction, penalty);
    return;
  }
  if (!nickname) nickname = member?.displayName || userDb?.nickname || "Неизвестно";
  const errors = await giveBlacklist(interaction.guild, member, {
    userId: rawId,
    nickname,
    staticId,
    reason,
    duration,
    addedBy: actor.user,
  });
  let done = `Пользователь <@${rawId}> занесен в ЧС.`;
  if (errors.length) done += `\nОшибки: ${errors.join(", ")}`;
  await replyText(interaction, done);
}

async function onBlacklistRemove(interaction: AppInteraction): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.guild) return;
  await deferV2(interaction);
  const actor = await actorOf(interaction);
  if (!actor || !canManageAudit(actor)) {
    logAccess("blacklist_remove", interaction.user.id, false);
    await replyText(interaction, "Недостаточно прав.");
    return;
  }
  const channelError = auditChannelError(interaction);
  if (channelError) {
    await replyText(interaction, channelError);
    return;
  }
  const rawId = modalValue(interaction, "target_id").trim();
  if (!/^\d+$/.test(rawId)) {
    await replyText(interaction, "Неверный формат Discord ID.");
    return;
  }
  const reason = sanitizeUserText(modalValue(interaction, "reason"));
  let listed = false;
  try {
    listed = isBlacklisted(rawId);
  } catch (error) {
    if (error instanceof DatabaseCheckError) {
      await replyText(interaction, "Не удалось проверить чёрный список. Действие остановлено.");
      return;
    }
    throw error;
  }
  const member = await interaction.guild.members.fetch(rawId).catch(() => null);
  const userDb = getUser(rawId);
  const penalty = punitiveRefusal(actor, interaction.guild, member, rawId, userDb?.rank);
  if (penalty) {
    await replyText(interaction, penalty);
    return;
  }
  if (!listed) {
    await replyText(interaction, `Пользователь <@${rawId}> не состоит в ЧС.`);
    return;
  }
  const errors = await takeBlacklist(interaction.guild, rawId, reason, actor.user);
  let done = `Пользователь <@${rawId}> вынесен из ЧС.`;
  if (errors.length) done += `\nОшибки: ${errors.join(", ")}`;
  await replyText(interaction, done);
}
