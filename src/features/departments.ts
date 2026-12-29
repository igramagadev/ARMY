import {
  ButtonStyle, ComponentType, ContainerBuilder, MediaGalleryBuilder, TextInputStyle,
  type GuildMember, type ModalSubmitInteraction,
} from "discord.js";
import sharp from "sharp";
import { ACCENT, DEPARTMENT_DESTINATIONS, settings, type DepartmentDestination } from "../config/settings.js";
import {
  beginOperation, completeOperation, operationSent, operationPending, operationFailed,
  addAuditRecord, getTransfer, pendingTransfer, saveTransfer, type Transfer,
  bindDepartmentApplication,
  commandRefusal,
  createDepartmentApplication,
  finishDepartmentApplication,
  getDepartmentApplication,
  getUser,
  rememberPosition,
} from "../database/db.js";
import { createLogger, securityEvent } from "../utils/logger.js";
import { tryLock } from "../utils/guard.js";
import {
  blacklistBlockMessage,
  canonicalDept,
  discordReason,
  fitNickname,
  getNicknameAndRolesForRank,
  HOLDING_DEPARTMENT,
  isVkSubDepartment,
  plainName,
  resolveDepartmentRoleIds,
  sanitizeUserText,
} from "../utils/personnel.js";
import {
  canManageApplications, dutyNickname,
  memberDepartment,
  memberRankName,
  resolveTextChannel,
  roleCanBeGranted,
  sendDm,
  userTag,
} from "../utils/roles.js";
import { actionRow, button, containerOf, line, modalOf, text, V2_FLAG } from "../utils/ui.js";
import { deferV2, modalValue, replyText, type AppInteraction } from "./interact.js";

const logger = createLogger("bot.departments");

type Mode = "apply" | "transfer";

function destinationKey(value: string): DepartmentDestination | undefined {
  return (Object.keys(DEPARTMENT_DESTINATIONS) as DepartmentDestination[])
    .find((key) => DEPARTMENT_DESTINATIONS[key] === value);
}

function parentDepartment(source: string): string {
  return isVkSubDepartment(source) ? DEPARTMENT_DESTINATIONS.vk : canonicalDept(source);
}

function submissionError(member: GuildMember, mode: Mode, source: string): string | null {
  const block = blacklistBlockMessage(member.id);
  if (block) return block;
  const rank = memberRankName(member, member.guild);
  if (getUser(member.id)?.status !== "active" || !rank) return "Форма доступна действующим военнослужащим со званием.";
  if (["рядовой", "ефрейтор"].includes(rank.toLocaleLowerCase("ru")) || source === "Нет") {
    return "Форма станет доступна после назначения в ВБП или подразделение.";
  }
  if (mode === "apply" && source !== HOLDING_DEPARTMENT) {
    return "Заявление доступно из ВБП. Если вы уже в подразделении, откройте форму перевода.";
  }
  if (mode === "transfer" && (source === HOLDING_DEPARTMENT || source === "Военная академия")) {
    return "Перевод доступен военнослужащим, которые уже состоят в подразделении.";
  }
  return null;
}

const MAX_ID_BYTES = 8_000_000;
const CERTIFICATE_NAME = "udostoverenie.jpg";
const OOC_TEMPLATE = "Возраст: \nОпыт: \nЗнание правил: ";

function reviewButtons(id: string) {
  return actionRow(
    button(`department:approve:${id}`, "Одобрить", ButtonStyle.Success),
    button(`department:reject:${id}`, "Отклонить", ButtonStyle.Danger),
  );
}

function transferLeads(dept: string): string[] {
  const key = destinationKey(parentDepartment(dept));
  return key ? settings().departmentRecipientRoleIds[key] : [];
}

export function transferCard(input: Transfer) {
  const { userId, name, certificateNumber, rank, source, destination, recipientIds } = input;
  const recipients = recipientIds.length
    ? recipientIds.map((id) => `<@&${id}>`).join(" ")
    : `Руководство подразделения «${destination}»`;
  const card = containerOf(
    text("# Заявление на перевод в другой отдел"),
    text(`**Заявитель** <@${userId}>`),
    line(),
    text([
      `1. **Имя и фамилия** · ${name}`,
      `2. **Номер удостоверения** · ${certificateNumber}`,
      `3. **Звание** · ${rank}`,
      `4. **Текущий отдел** · ${source}`,
      `5. **Отдел для перевода** · ${destination}`,
      `6. **Кому** · ${recipients}`,
    ].join("\n")),
  );
  const vote = (id?: string) => id ? `<@${id}>` : "ожидание";
  card.addSeparatorComponents(line()).addTextDisplayComponents(text(
    `**Текущий отдел** · ${vote(input.outgoing)}\n**Принимающий отдел** · ${vote(input.incoming)}`
  ));
  if (input.state === "pending") {
    card.addActionRowComponents(actionRow(
      button("department:vote:outgoing","Одобрить уход",ButtonStyle.Success).setDisabled(!!input.outgoing),
      button("department:vote:incoming","Одобрить приём",ButtonStyle.Success).setDisabled(!!input.incoming),
      button("department:vote:reject","Отклонить",ButtonStyle.Danger),
    ));
  } else {
    card.addTextDisplayComponents(text(input.state === "approved" ? "Перевод выполнен" :
      input.rejectedBy ? `Отклонил <@${input.rejectedBy}>` : "Заявление утратило актуальность"));
  }
  return card;

}

function normalizeCertificateNumber(value: string): string {
  return value.trim().replace(/^[№#]\s*/u, "").replace(/\s*[-‐‑‒–—−]\s*/gu, "-").replace(/\s+/gu, "-");
}

function validCertificateNumber(value: string): boolean {
  return value.length <= 24 && /^\d+(?:-\d+)?$/.test(value);
}

function readOoc(value: string) {
  const match = /^Возраст:[ \t]*(\d{1,3})(?:[ \t]*(?:лет|год|года))?[ \t]*\r?\nОпыт:[ \t]*(10|[1-9])(?:[ \t]*\/[ \t]*10)?[ \t]*(.*)\r?\nЗнание правил:[ \t]*(10|[1-9])(?:[ \t]*\/[ \t]*10)?$/iu.exec(value.trim());
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 120 || /^\d/.test(match[3])) return null;
  return { age: Number(match[1]), experience: Number(match[2]), notes: match[3].trim(), rules: Number(match[4]) };
}

async function certificateImage(interaction: ModalSubmitInteraction): Promise<Buffer | null> {
  const file = interaction.fields.getUploadedFiles("certificate")?.first();
  if (!file?.contentType?.startsWith("image/") || file.size > MAX_ID_BYTES) return null;
  try {
    const response = await fetch(file.url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_ID_BYTES) return null;
    return await sharp(bytes, { limitInputPixels: 25_000_000 })
      .rotate().resize(2400, 2400, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 92 }).toBuffer();
  } catch {
    return null;
  }
}

function applicationCard(input: {
  id: string;
  userId: string;
  destination: string;
  recipientIds: string[];
  name: string;
  certificateNumber: string;
  signature: string;
  date: string;
  ooc: NonNullable<ReturnType<typeof readOoc>>;
}) {
  const { id, userId, destination, recipientIds, name, certificateNumber, signature, date, ooc } = input;
  const recipients = recipientIds.length
    ? recipientIds.map((roleId) => `<@&${roleId}>`).join("\n")
    : `Руководству подразделения «${destination}»`;
  return containerOf(
    text("# Заявление в подразделение"),
    text(`**Кому**\n${recipients}\n**От кого** <@${userId}>`),
    line(),
    text(`Я, ${name}, желаю продолжить службу в подразделении «${destination}». Обязуюсь пройти подготовку в установленный срок, изучить законодательство и уставную документацию. Понимаю требования к моральным и деловым качествам и к уровню подготовки.`),
    text(`**Номер служебного удостоверения** ${certificateNumber}\n**Дата** ${date}\n**Подпись** ${signature}`),
    new MediaGalleryBuilder().addItems((item) => item
      .setURL(`attachment://${CERTIFICATE_NAME}`).setDescription("Игровое служебное удостоверение")),
    line(),
    text([
      "### OOC",
      `**Возраст** ${ooc.age}`,
      `**Опыт в дисциплинарных отделах** ${ooc.experience}/10${ooc.notes ? ` · ${ooc.notes}` : ""}`,
      `**Знание правил сервера, поставок и ПГО** ${ooc.rules}/10`,
    ].join("\n")),
    reviewButtons(id),
  );
}

async function intake(interaction: AppInteraction, mode: Mode): Promise<void> {
  const config = settings();
  const panelId = mode === "apply" ? config.departmentApplicationPanelId : config.departmentTransferPanelId;
  if (!interaction.guild || interaction.channelId !== panelId) return;
  if (interaction.isModalSubmit()) await deferV2(interaction);
  const member = interaction.inCachedGuild()
    ? interaction.member : await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  if (!member) return replyText(interaction, "Военнослужащий не найден.");
  const source = memberDepartment(member, member.guild);
  const error = submissionError(member, mode, source);
  if (error) return replyText(interaction, error);

  const choices = Object.values(DEPARTMENT_DESTINATIONS).filter((destination) => {
    const key = destinationKey(destination)!;
    return config.departmentRoleIds[destination] && destination !== parentDepartment(source)
      && (mode === "transfer" || config.departmentReviewChannelIds[key]);
  });
  if (!choices.length) return replyText(interaction, "Нет доступных подразделений.");

  if (interaction.isButton()) {
    const user = getUser(member.id);
    const savedName = user?.nickname?.trim();
    const savedNumber = normalizeCertificateNumber(user?.staticId ?? "");
    await interaction.showModal(modalOf(
      `department:${mode}:form`,
      mode === "apply" ? "Заявление в подразделение" : "Перевод между подразделениями",
      [
        { customId: "full_name", label: "Игровое имя и фамилия", maxLength: 80, placeholder: "Иван Иванов", value: savedName && savedName !== "Не указан" && /\S\s+\S/u.test(savedName) ? savedName : undefined },
        { customId: "certificate_number", label: "Номер игрового удостоверения", maxLength: 24, placeholder: "123-456", value: validCertificateNumber(savedNumber) ? savedNumber : undefined },
        { customId: "destination", label: mode === "transfer" ? "Отдел для перевода" : "Подразделение", choices },
        ...(mode === "apply" ? [
          { customId: "certificate", label: "Скрин игрового удостоверения", upload: true, description: "Изображение до 8 МБ" },
          { customId: "ooc", label: "OOC · возраст, опыт и знание правил", description: "Оценки от 1 до 10. Укажите другие проекты в строке «Опыт». Знание правил включает поставки и ПГО.", style: TextInputStyle.Paragraph, maxLength: 450, value: OOC_TEMPLATE },
        ] : []),
      ],
    ));
    return;
  }
  if (!interaction.isModalSubmit()) return;
  const destination = modalValue(interaction, "destination");
  const key = destinationKey(destination);
  if (!key || !choices.some((choice) => choice === destination)) {
    return replyText(interaction, "Выберите доступное подразделение.");
  }
  const channelId = mode === "apply" ? config.departmentReviewChannelIds[key] : config.departmentTransferChannelId;
  const channel = await resolveTextChannel(member.guild, channelId);
  if (!channel) return replyText(interaction, "Канал для рассмотрения недоступен. Сообщите администрации.");

  const name = sanitizeUserText(modalValue(interaction, "full_name")).trim().replace(/\s+/gu, " ");
  const nameParts = name.split(" ");
  if (nameParts.length < 2) {
    return replyText(interaction, "В поле «Игровое имя и фамилия» укажите оба слова, например Иван Иванов.");
  }
  const certificateNumber = normalizeCertificateNumber(modalValue(interaction, "certificate_number"));
  if (!validCertificateNumber(certificateNumber)) {
    return replyText(interaction, "В поле «Номер игрового удостоверения» укажите цифры. Можно ввести номер целиком или двумя группами через дефис.");
  }
  const recipientIds = config.departmentRecipientRoleIds[key].filter((roleId) => member.guild.roles.cache.has(roleId));
  if (mode === "transfer") {
    const rank = memberRankName(member, member.guild);
    if (!rank) return replyText(interaction, "Не удалось определить звание по ролям.");
    const leads = [...new Set([...transferLeads(source), ...recipientIds])];
    if (!transferLeads(source).length || !recipientIds.length) return replyText(interaction,"Руководство отделов не настроено.");
    const unlock = await tryLock("transfer:" + member.id);
    if (!unlock) return replyText(interaction,"Заявление уже обрабатывается.");
    try {
      if (pendingTransfer(member.id)) return replyText(interaction,"У вас уже есть заявление на перевод.");
      const request: Transfer = { userId: member.id, name, certificateNumber, rank, source, destination, recipientIds: leads, state:"pending" };
      const message = await channel.send({
        components: [transferCard(request)], flags: V2_FLAG,
        allowedMentions: { parse: [], roles: leads }, nonce: interaction.id, enforceNonce: true,
      });
      try { saveTransfer(message.id, request); }
      catch (error) {
        await message.delete().catch(() => undefined);
        throw error;
      }
    } finally { unlock(); }
    return replyText(interaction, "Заявление отправлено в канал переводов.");
  }

  const ooc = readOoc(sanitizeUserText(modalValue(interaction, "ooc")));
  if (!ooc) {
    return replyText(interaction, "Заполните три строки OOC. Пример — «Возраст: 18», «Опыт: 7/10», «Знание правил: 8/10». Другие проекты можно указать после оценки опыта.");
  }
  const certificate = await certificateImage(interaction);
  if (!certificate) return replyText(interaction, "Приложите читаемый скрин игрового удостоверения до 8 МБ.");
  const id = interaction.id;
  const card = applicationCard({
    id, userId: member.id, destination, recipientIds, name, certificateNumber,
    signature: nameParts.at(-1)!,
    date: new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow" }).format(interaction.createdAt),
    ooc,
  });
  if (!createDepartmentApplication(id, member.id, destination, "Заявление о продолжении службы в подразделении")) {
    return replyText(interaction, "У вас уже есть заявление на рассмотрении.");
  }
  const message = await channel.send({
    components: [card],
    files: [{ attachment: certificate, name: CERTIFICATE_NAME }],
    flags: V2_FLAG,
    allowedMentions: { roles: recipientIds },
    nonce: id,
    enforceNonce: true,
  }).catch((error: unknown) => {
    finishDepartmentApplication(id, "cancelled", "");
    throw error;
  });
  bindDepartmentApplication(id, message.id);
  await replyText(interaction, "Заявление отправлено на рассмотрение.");

}

async function review(interaction: AppInteraction, decision: string, id: string): Promise<void> {
  if (!interaction.isButton() || !interaction.inCachedGuild() || interaction.message.author.id !== interaction.client.user.id) return;
  await deferV2(interaction);
  const actor = interaction.member;
  if (!canManageApplications(actor)) return replyText(interaction, "Рассмотрение доступно старшему составу.");
  const initial = getDepartmentApplication(id);
  const key = initial && destinationKey(initial.destination);
  if (!initial || !key || interaction.channelId !== settings().departmentReviewChannelIds[key]
    || (initial.messageId && interaction.message.id !== initial.messageId)) {
    return replyText(interaction, "Заявление не найдено в этом канале.");
  }
  if (actor.id === initial.userId) return replyText(interaction, "Своё заявление рассматривать нельзя.");
  const unlock = await tryLock(`department-review:${initial.userId}`, 2000);
  if (!unlock) return replyText(interaction, "Заявление уже рассматривается.");
  try {
    if (operationPending("application:"+id)) return replyText(interaction,"Назначение требует сверки с кадровым аудитом.");
    const request = getDepartmentApplication(id);
    if (!request || request.status !== "pending") return replyText(interaction, "Заявление уже обработано.");
    const target = await interaction.guild.members.fetch({ user: request.userId, force: true }).catch(() => null);
    const approved = decision === "approve";
    if (approved) {
      if (!target) return replyText(interaction, "Автор заявления отсутствует на сервере.");
      const error = submissionError(target, "apply", memberDepartment(target, target.guild));
      if (error) return replyText(interaction, error);
      const refusal = commandRefusal(actor.id, target.id, true);
      if (refusal) return replyText(interaction, refusal);
      const moved = await approveDepartment(actor, target, request.destination, request.reason, "application:"+id);
      if (!moved) return replyText(interaction, "Перевод не выполнен. Проверьте права бота и порядок ролей.");
    }
    finishDepartmentApplication(id, approved ? "approved" : "rejected", actor.id);
    if (approved) completeOperation("application:"+id);
    const result = approved ? "Заявление одобрено. Подразделение назначено." : "Заявление отклонено.";
    const original = interaction.message.components.find((component) => component.type === ComponentType.Container);
    if (original) {
      const card = new ContainerBuilder(original.toJSON()).setAccentColor(ACCENT);
      const buttons = card.components.findIndex((component) => component.toJSON().type === ComponentType.ActionRow);
      if (buttons >= 0) card.spliceComponents(buttons, 1);
      card.addTextDisplayComponents(text(result));
      await interaction.message.edit({
        components: [card], allowedMentions: { parse: [] },
        attachments: [...interaction.message.attachments.keys()].map((attachmentId) => ({ id: attachmentId })),
      }).catch((error: unknown) => logger.exception(`Не удалось обновить заявление ${id}`, error));
    }
    if (target) {
      await sendDm(target.user, [containerOf(text(result), text(`Подразделение — ${request.destination}`))]);
    }
    await replyText(interaction, result);
  } finally {
    unlock();
  }
}

async function approveDepartment(actor: GuildMember, target: GuildMember, destination: string, reason: string, operation: string, source = "ВБП"): Promise<boolean> {
  const config = settings();
  const guild = target.guild;
  const rank = memberRankName(target, guild);
  const user = getUser(target.id);
  if (!rank || !user || !target.manageable) return false;

  const name = plainName(user.nickname && user.nickname !== "Не указан" ? user.nickname : target.displayName);
  const [nickname, position, department] = getNicknameAndRolesForRank(name, rank, destination);
  if (department !== destination) return false;
  const departmentRoles = resolveDepartmentRoleIds(destination);
  if (!departmentRoles.length) return false;
  const positionId = position && config.positionRoleIds[position];
  const wanted = new Set(departmentRoles);
  if (positionId) wanted.add(positionId);
  const replaced = new Set([...Object.values(config.departmentRoleIds), ...Object.values(config.positionRoleIds), config.cadetRoleId]);
  const removed = target.roles.cache.filter((role) => replaced.has(role.id) && !wanted.has(role.id));
  const added = [...wanted].filter((id) => !target.roles.cache.has(id));
  if ([...removed.keys(), ...added].some((id) => {
    const role = guild.roles.cache.get(id);
    return !role || role.managed || !roleCanBeGranted(guild.members.me, role);
  })) return false;

  const prefix = nickname.split(" | ", 1)[0];
  const roles = [...target.roles.cache.keys()].filter((id) => id !== guild.id && !removed.has(id));
  const normalNick = fitNickname(prefix, name);
  if (!beginOperation(operation,operation.startsWith("application:")?"application":"transfer",target.id,actor.id)) return false;
  const updated = await target.edit({
    roles: [...roles, ...added],
    nick: dutyNickname(target.id, name, normalNick, false),
    reason: discordReason("Заявление в подразделение", actor.id, target.id),
  }).catch((error: unknown) => {
    operationFailed(operation,error);
    logger.exception(`Не удалось перевести ${target.id} в ${destination}`, error);
    return null;
  });
  if (!updated) return false;
  operationSent(operation,target.id);
  dutyNickname(target.id, name, normalNick);
  rememberPosition(target.id, positionId ? position : null);
  if (!addAuditRecord({
    action: "Перевод",
    targetUserId: target.id,
    targetUserName: userTag(target),
    targetStaticId: user.staticId,
    targetRank: rank,
    targetPosition: destination,
    reason: `Из ${source} в ${destination}. ${reason}`,
    performedById: actor.id,
    performedByName: userTag(actor),
    issuedRoles: added.map((id) => guild.roles.cache.get(id)?.name ?? id).join(", "),
    removedRoles: removed.map((role) => role.name).join(", "),
  })) throw Error("Требуется сверка перевода "+operation);
  return true;
}

export function transferVoteError(request: Transfer, actor: string, side: string, outgoing: boolean, incoming: boolean) {
  if (request.userId === actor) return "Свою заявку рассматривать нельзя.";
  if (side === "reject") return outgoing || incoming ? null : "Недостаточно прав.";
  if (side !== "outgoing" && side !== "incoming") return "Неизвестное действие.";
  if (side === "outgoing" ? !outgoing : !incoming) return "Решение доступно руководству соответствующего отдела.";
  if (request[side]) return "Отдел уже согласовал перевод.";
  if (request.outgoing === actor || request.incoming === actor) return "Нужно согласование другого руководителя.";
  return null;
}

async function vote(interaction: AppInteraction, side: string) {
  if (!interaction.isButton() || !interaction.inCachedGuild() ||
      interaction.channelId !== settings().departmentTransferChannelId ||
      interaction.message.author.id !== interaction.client.user.id) return;
  await deferV2(interaction);
  const id = interaction.message.id;
  const first = getTransfer(id);
  if (!first) return replyText(interaction,"Заявление не найдено.");
  const unlock = await tryLock("transfer:" + first.userId, 3000);
  if (!unlock) return replyText(interaction,"Перевод обрабатывается.");
  try {
    if (operationPending("transfer:"+id)) return replyText(interaction,"Перевод требует сверки с кадровым аудитом.");
    const request = getTransfer(id)!;
    const update = () => interaction.message.edit({ components:[transferCard(request)], allowedMentions:{parse:[]} });
    if (request.state !== "pending") {
      await update();
      return replyText(interaction,"Решение уже принято.");
    }
    const actor = interaction.member;
    const leads = (member: GuildMember, dept: string) => transferLeads(dept).some(role => member.roles.cache.has(role));
    const error = blacklistBlockMessage(actor.id) || transferVoteError(request,actor.id,side,leads(actor,request.source),leads(actor,request.destination));
    securityEvent("transfer_vote", { actor:actor.id, target:request.userId, side, message:id, allowed:!error });
    if (error) return replyText(interaction,error);
    if (side === "reject") {
      request.state = "rejected";
      request.rejectedBy = actor.id;
    } else {
      const target = await interaction.guild.members.fetch({user:request.userId, force:true});
      const source = memberDepartment(target, target.guild);
      if (source !== request.source || submissionError(target,"transfer",source) || !target.roles.cache.has(settings().baseRoleId)) {
        request.state = "obsolete";
      } else {
        const previous = request.outgoing || request.incoming;
        if (previous) {
          const prior = await interaction.guild.members.fetch({user:previous,force:true}).catch(error => {
            if (error.code === 10007) return null;
            throw error;
          });
          if (!prior || !leads(prior,request.outgoing ? source : request.destination) || blacklistBlockMessage(previous)) {
            delete request.outgoing;
            delete request.incoming;
          }
        }
        if (side === "outgoing") request.outgoing = actor.id;
        else request.incoming = actor.id;
        if (request.outgoing && request.incoming) {
          const moved = await approveDepartment(actor,target,request.destination,
            `Согласовали ${request.outgoing} и ${request.incoming}`,"transfer:"+id,source);
          if (!moved) return replyText(interaction,"Не удалось назначить роли. Повторите согласование после проверки прав бота.");
          request.state = "approved";
        }
      }
    }
    saveTransfer(id,request);
    if (request.state==="approved") completeOperation("transfer:"+id);
    securityEvent("transfer_result",{ actor:actor.id, target:request.userId, message:id, state:request.state });
    logger.info(`Перевод message=${id} actor=${actor.id} target=${request.userId} side=${side} state=${request.state}`);
    await update();
    await replyText(interaction,request.state === "pending" ? "Согласование записано. Ожидается второй отдел." :
      request.state === "approved" ? "Перевод выполнен." : "Заявление закрыто.");
  } finally { unlock(); }
}

export async function handleDepartmentInteraction(interaction: AppInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith("department:")) return false;
  const [, action, suffix] = interaction.customId.split(":");
  if (action === "vote") await vote(interaction, suffix);
  else if (action === "apply" || action === "transfer") await intake(interaction, action);
  else if ((action === "approve" || action === "reject") && suffix) await review(interaction, action, suffix);
  return true;
}
