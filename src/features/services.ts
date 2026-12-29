import { memoRules, stockError, restrictedItems } from "../utils/stock.js";
export { memoRules };
import {
  ButtonStyle,
  MediaGalleryBuilder,
  type Guild,
  type GuildMember,
  type ModalSubmitInteraction,
} from "discord.js";
import sharp from "sharp";
import { DEPARTMENT_DESTINATIONS, settings, type DepartmentDestination } from "../config/settings.js";
import {
  beginOperation, completeOperation, operationSent, operationPending, operationFailed,
  currentServiceStart,
  getUser,
  latestForm,
  lastNatoIssue,
  lastStockIssue,
  liveLeaves,
  serviceForm,
  storeServiceForm,
  type FormKind,
  type ServiceForm,
} from "../database/db.js";
import { blacklistBlockMessage, isVkSubDepartment, plainName, sanitizeUserText } from "../utils/personnel.js";
import {
  leaveNickname,
  isSenior,
  isSs,
  memberDepartment,
  memberRankName,
  resolveTextChannel,
  roleCanBeGranted,
  sendDm,
} from "../utils/roles.js";
import {
  actionRow,
  button,
  componentTexts,
  containerOf,
  line,
  modalOf,
  text,
  V2_FLAG,
  type ModalField,
} from "../utils/ui.js";
import { MSK } from "../utils/time.js";
import { parsePassStamp } from "../utils/passes.js";
import { tryLock } from "../utils/guard.js";
import { createLogger, securityEvent, logAccess } from "../utils/logger.js";
import { deferV2, modalValue, replyText, replyV2, type AppInteraction } from "./interact.js";

const logger = createLogger("bot.services");
const DAY = 86400000;
const HOUR = 3600000;
const date = (ms: number) => new Date(ms).toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow" });
const titles: Record<FormKind, string> = {
  stock: "Запрос склада",
  audit: "Аудит склада",
  timeOff: "IC · Отгул",
  ic: "IC · Отпуск",
  ooc: "OOC · Отпуск",
  plates: "Реестр госномеров",
  ticket: "Рапорт на военный билет",
};
const vacation = (kind: FormKind) => kind === "ic" || kind === "ooc";
const reviewChannel = (kind: FormKind) =>
  kind === "stock" ? settings().services.stockReview : settings().services[kind];

export function servicePanel(kind: FormKind) {
  const hints: Record<FormKind, string> = {
    stock: `Укажите полные названия и количество предметов. Правила и нормы — <#${settings().services.memo}>.`,
    audit: "Самостоятельное получение со склада для штаба бригады и генерального штаба.",
    timeOff: "Укажите причину и время начала и окончания по Москве.",
    ic: "Укажите IC-причину и даты отпуска. Последний день включён.",
    ooc: "Укажите OOC-причину и даты отпуска. Последний день включён.",
    plates: "От подполковника. Укажите марку, госномер и приложите фото автомобиля.",
    ticket: "Рапорт доступен со звания сержанта после 5 полных суток непрерывной службы в ВС РФ.",
  };
  return containerOf(
    text("# " + titles[kind]),
    text(hints[kind]),
    line(),
    actionRow(
      button("service:" + kind, kind === "audit" ? "Записать выдачу" : "Открыть форму", ButtonStyle.Primary),
    ),
  );
}
export const serviceKinds = Object.keys(titles) as FormKind[];

function chiefs(member: GuildMember) {
  const config = settings();
  const dept = memberDepartment(member, member.guild);
  const key = isVkSubDepartment(dept)
    ? "vk"
    : (Object.keys(DEPARTMENT_DESTINATIONS) as DepartmentDestination[]).find(
        (k) => DEPARTMENT_DESTINATIONS[k] === dept,
      );
  const ids = key
    ? [...config.departmentRecipientRoleIds[key]]
    : [config.commandChiefRoleId, ...config.commandDeputyRoleIds];
  if (key === "vk") ids.push(config.services.recruitment);
  return ids.filter((id) => member.guild.roles.cache.has(id));
}

function rankOf(member: GuildMember) {
  return (
    member.roles.cache.find((r) =>
      ["1576202247656833094", "1576202251708665956", "1576202255810437262"].includes(r.id),
    )?.name || memberRankName(member)
  );
}

export function ticketRefusal(rank: string, start: Date | null, now = Date.now()): string | null {
  const ranks = settings().ranks;
  const minimum = ranks.indexOf("Сержант");
  if (minimum < 0 || (ranks.indexOf(rank) < minimum && !/^Генерал[- ]/iu.test(rank))) {
    return `Для рапорта нужно звание от сержанта. Текущее звание — ${rank}.`;
  }
  if (!start || !Number.isFinite(start.getTime())) return "В кадровой базе нет подтверждённой даты приёма в ВС РФ.";
  const available = start.getTime() + 5 * DAY;
  if (now >= available) return null;
  const days = Math.max(0, Math.floor((now - start.getTime()) / DAY));
  return `Полных суток службы — ${days} из 5. Подать рапорт можно <t:${Math.ceil(available / 1000)}:F>.`;
}

function refusal(member: GuildMember, kind: FormKind) {
  const block = blacklistBlockMessage(member.id);
  if (block) return block;
  if (kind === "audit") return isSs(member) ? null : "Запись доступна только штабу бригады и генеральному штабу.";
  const rank = rankOf(member);
  if (kind === "plates")
    return rank && /^(Подполковник|Полковник|Генерал[- ].+)$/i.test(rank)
      ? null
      : "Регистрация доступна от подполковника.";
  if (!rank || !member.roles.cache.has(settings().baseRoleId)) return "Требуются роли военнослужащего и звания.";
  if (kind === "ticket") {
    if (member.roles.cache.has(settings().firedRoleId)) return "Для рапорта нужна действующая служба в ВС РФ.";
    return ticketRefusal(rank, currentServiceStart(member.id));
  }
  return null;
}

function formFields(member: GuildMember, kind: FormKind): ModalField[] {
  const user = getUser(member.id);
  const name = user?.nickname && user.nickname !== "Не указан" ? user.nickname : plainName(member.displayName);
  const rank = rankOf(member) ?? "";
  const position =
    user?.positionName ||
    (["Рядовой", "Ефрейтор"].includes(rank) ? "Курсант" : "") ||
    Object.entries(settings().positionRoleIds).find(([, id]) => member.roles.cache.has(id))?.[0] ||
    "";
  const number = user?.staticId && user.staticId !== "Не указан" ? user.staticId : "";
  const identity = { customId: "identity", label: "ФИО | Статик", value: name + " | " + number, maxLength: 100 };
  const items = {
    customId: "items",
    label: "Что получаете со склада",
    description: "Каждый предмет с новой строки. Например, 1 стак 100% аптек или 500 материалов.",
    style: 2,
    maxLength: 1200,
  };
  if (kind === "audit") return [items];
  if (kind === "stock") return [identity, items];
  if (kind === "plates")
    return [
      { ...identity, label: "Имя Фамилия | Номер удостоверения" },
      { customId: "position", label: "Звание и должность", value: rank + " | " + position, maxLength: 130 },
      { customId: "car", label: "Марка и госномер автомобиля", maxLength: 100 },
      { customId: "photo", label: "Фотокарточка автомобиля", upload: true, fileTypes: ["image"] },
    ];
  if (kind === "ticket")
    return [
      {
        customId: "from",
        label: "От кого (в родительном падеже)",
        placeholder: "Прапорщика Виталия Филатова",
        maxLength: 120,
      },
      { customId: "name", label: "Имя и фамилия", value: name, maxLength: 120 },
      { customId: "position", label: "Текущая должность", value: position, maxLength: 100 },
      { customId: "number", label: "Номер служебного удостоверения", value: number, maxLength: 30 },
      { customId: "signature", label: "Подпись", value: name.split(" ").at(-1), maxLength: 60 },
    ];
  const placeholder = kind === "timeOff" ? "ДД.ММ.ГГГГ ЧЧ:ММ или ЧЧ:ММ" : "ДД.ММ.ГГГГ";
  return [
    { customId: "number", label: "Статик", value: number, maxLength: 30 },
    {
      customId: "reason",
      label: kind === "timeOff" ? "Причина отгула" : "Причина отпуска",
      style: 2,
      maxLength: 700,
    },
    { customId: "start", label: "Начало (МСК)", placeholder, maxLength: 16 },
    { customId: "end", label: "Окончание (МСК)", placeholder, maxLength: 16 },
  ];
}

export function leavePeriod(from: string, to: string, hourly: boolean, now: number) {
  const clock = /^\d{2}:\d{2}$/;
  function stamp(value: string) {
    const raw = hourly ? (clock.test(value) ? date(now) + " " + value : value) : value + " 00:00";
    return (parsePassStamp(raw)?.getTime() ?? NaN) - MSK;
  }
  const start = stamp(from);
  let end = stamp(to);
  if (!hourly || (clock.test(from) && clock.test(to) && end < start)) end += DAY;
  return end > start && end > now ? { start, end } : null;
}

async function stockRules(member: GuildMember) {
  const channel = await resolveTextChannel(member.guild, settings().services.memo);
  if (!channel) throw new Error("Памятка недоступна");
  const messages = await channel.messages.fetch({ limit: 100 });
  const body = [...messages.values()]
    .map((m) => [
      m.content,
      ...componentTexts(m.components),
      ...m.embeds.flatMap((e) => [e.description, ...e.fields.map((f) => f.value)]),
    ].filter(Boolean).join("\n"))
    .find(text => /памятка склада/iu.test(text) && /Норма\s+<@&/iu.test(text)) ?? "";
  return memoRules(body, [...member.roles.cache.keys()]);
}

function auditBody(issuer: string, recipient: string, items: string, now: number) {
  return [
    `**Кто выдал** · <@${issuer}>`,
    `**Кому** · <@${recipient}>`,
    "**Что выдали**",
    items,
    "**Дата** · " + date(now),
  ].join("\n");
}

export function renderService(f: ServiceForm) {
  const pending = f.state === "pending";
  const result = f.state === "rejected" ? "Отказано" : f.kind === "stock" ? "Выдано" : "Одобрено";
  const card = containerOf(text("# " + titles[f.kind]), text(f.body));
  if (f.kind === "plates")
    card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems((i) => i.setURL("attachment://car.jpg")));
  if (f.kind !== "audit") {
    card.addSeparatorComponents(line());
    if (pending)
      card.addActionRowComponents(
        actionRow(
          button("service:yes", f.kind === "stock" ? "Выдать" : "Одобрить", ButtonStyle.Success),
          button("service:no", f.kind === "stock" ? "Отказать" : "Отклонить", ButtonStyle.Danger),
        ),
      );
    else {
      card.addTextDisplayComponents(text(`**${result}** · <@${f.reviewer}>`));
      if (f.kind === "ticket" && f.state === "approved") {
        if (f.auditId) card.addTextDisplayComponents(text("Выдача зарегистрирована."));
        else card.addActionRowComponents(proofButton(f.id));
      }
    }
  }
  return card;
}

async function uploadedPhoto(i: ModalSubmitInteraction) {
  const file = i.fields.getUploadedFiles("photo")?.first();
  if (!file?.contentType?.startsWith("image/") || file.size > 8000000) return null;
  try {
    const res = await fetch(file.url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > 8000000) return null;
    return await sharp(bytes, { limitInputPixels: 25000000 })
      .rotate()
      .resize(2000, 2000, { fit: "inside", withoutEnlargement: true })
      .jpeg()
      .toBuffer();
  } catch {
    return null;
  }
}

async function submit(i: ModalSubmitInteraction, member: GuildMember, kind: FormKind) {
  const config = settings();
  const s = config.services;
  const author = member.id;
  const now = Date.now();
  const previous = latestForm(author, kind);
  if (kind === "stock" && previous?.state === "pending")
    return replyText(i, "Ваш запрос склада ещё рассматривается.");
  if (kind !== "stock" && previous && now - previous.created < 15000)
    return replyText(i, "Заявление уже отправлено. Подождите 15 секунд.");
  const values: Record<string, string> = {};
  for (const field of formFields(member, kind)) {
    if (field.upload) continue;
    const value = sanitizeUserText(modalValue(i, field.customId));
    if (!value || value.endsWith("|")) return replyText(i, "Заполните поле «" + field.label + "».");
    values[field.customId] = value;
  }
  const f: ServiceForm = {
    id: i.id,
    author,
    kind,
    created: now,
    state: "pending",
    roles: [],
    users: [],
    body: "",
  };
  const tag = `<@${author}>`;
  const mention = (id: string) => `<@&${id}>`;
  const today = date(now);
  let photo: Buffer | null = null;
  if (values.identity && !/^.+\|\s*[^|\s]+$/u.test(values.identity))
    return replyText(i, "Укажите имя и номер через |.");
  if (kind === "stock" || kind === "audit") {
    if (kind === "stock" && /[\r\n]/.test(values.identity))
      return replyText(i, "ФИО и статик укажите в одной строке.");
    const rules = await stockRules(member);
    const error = stockError(rules, values.items, lastNatoIssue(author), kind === "audit" ? [...member.roles.cache.keys()] : undefined);
    if (error) {
      securityEvent("stock_denied", { actor: author, kind, reason: error });
      return replyText(i, error + " Памятка — <#" + s.memo + ">.");
    }
    f.items = values.items;
    const next = lastStockIssue(author) + rules.hours * HOUR;
    if (now < next) return replyText(i, `Следующий запрос доступен <t:${Math.ceil(next / 1000)}:R>.`);
    if (kind === "audit") {
      f.state = "approved";
      f.body = auditBody(author, author, values.items, now);
    } else {
      f.roles = restrictedItems(values.items) ? rules.approvers : chiefs(member);
      f.body = [
        tag,
        values.identity,
        "**Звание** · " + rankOf(member),
        "**Запрошено**",
        values.items,
        "**Дата** · " + today,
        f.roles.map(mention).join(" "),
        `**Нормы** · <#${s.memo}>`,
        rules.norms.slice(0, 1200),
      ].join("\n");
    }
  } else if (kind === "ticket" || kind === "plates") {
    const ticket = kind === "ticket";
    f.users = ticket ? s.ticketUsers : [...s.plateUsers];
    const ids = ticket
      ? [config.commandChiefRoleId, s.deputy]
      : [config.commandChiefRoleId, s.deputy, s.staff, s.commandant];
    if (!f.users.length) f.roles = ids.filter(Boolean);
    const recipients = f.users.length ? f.users.map((id) => `<@${id}>`) : f.roles.map(mention);
    if (ticket) {
      const start = currentServiceStart(member.id);
      if (!start) return replyText(i, "Не удалось подтвердить дату приёма.");
      const days = Math.floor((now - start.getTime()) / DAY);
      const rank = rankOf(member);
      if (!rank) return replyText(i, "Не удалось подтвердить звание.");
      f.ticketInfo = { name: values.name, number: values.number, rank, days };
      f.body = [
        `Командиру бригады, генерал-майору — ${recipients[0] ?? ""}`,
        `Первому заместителю командира бригады, полковнику — ${recipients[1] ?? ""}`,
        `От ${values.from} · ${tag}`,
        "",
        "### Рапорт",
        `Я, ${rank} ${values.name}, нахожусь на должности «${values.position}». Прошу командование бригады рассмотреть мой рапорт на получение военного билета.`,
        "",
        "**Номер служебного удостоверения** · " + values.number,
        `**Служба в ВС РФ** · с ${date(start.getTime())} · полных суток — ${days}`,
        "**Подпись** · " + values.signature,
        "**Дата** · " + today,
      ].join("\n");
    } else {
      photo = await uploadedPhoto(i);
      if (!photo) return replyText(i, "Приложите читаемое изображение до 8 МБ.");
      if (s.traffic && !f.users.includes(s.traffic)) {
        f.users.push(s.traffic);
        recipients.push(`<@${s.traffic}>`);
      }
      f.body = [
        tag,
        values.identity,
        "**Звание и должность** · " + values.position,
        "**Автомобиль** · " + values.car,
        recipients.join(" "),
      ].join("\n");
    }
  } else {
    const period = leavePeriod(values.start, values.end, kind === "timeOff", now);
    if (!period)
      return replyText(i, "Проверьте даты и время. Окончание должно быть позже начала и текущего времени.");
    Object.assign(f, period);
    f.roles = chiefs(member);
    f.body = [
      tag + " | " + values.number,
      "**Причина** · " + values.reason,
      `**Срок** · <t:${period.start / 1000}:f> — <t:${(period.end - (vacation(kind) ? 60000 : 0)) / 1000}:f>`,
      f.roles.map(mention).join(" "),
    ].join("\n");
  }
  const channel = await resolveTextChannel(member.guild, reviewChannel(kind));
  if (!channel) return replyText(i, "Канал недоступен.");
  const message = await channel.send({
    components: [renderService(f)],
    flags: V2_FLAG,
    nonce: i.id,
    enforceNonce: true,
    files: photo ? [{ attachment: photo, name: "car.jpg" }] : [],
    allowedMentions: { parse: [], roles: f.roles, users: f.users },
  });
  f.id = message.id;
  try {
    storeServiceForm(f);
  } catch (error) {
    await message.delete().catch(() => undefined);
    throw error;
  }
  await replyText(i, `[Запись опубликована](${message.url})`);
}

async function syncLeave(guild: Guild, form: ServiceForm) {
  const now = Date.now();
  if (!form.start || !form.end || form.start > now) return;
  if (form.state === "scheduled" && form.end <= now && form.hadRole === undefined) {
    form.state = "finished";
    storeServiceForm(form);
    return;
  }
  const member = await guild.members.fetch({ user: form.author, force: true }).catch((error) => {
    if (error.code === 10007) return null;
    throw error;
  });
  if (!member) {
    form.state = "finished";
    storeServiceForm(form);
    return;
  }
  const role = guild.roles.cache.get(settings().services.leaveRole);
  if (!role || !roleCanBeGranted(guild.members.me, role) || !member.manageable)
    throw new Error("Проверьте роль отпуска и иерархию Discord");
  const expired = now >= form.end || !member.roles.cache.has(settings().baseRoleId);
  if (expired && form.hadRole === undefined) {
    form.state = "finished";
    storeServiceForm(form);
    return;
  }
  if (form.hadRole === undefined) {
    form.hadRole = member.roles.cache.has(role.id);
    form.nickname = member.nickname;
    form.leaveNick = leaveNickname(form.end, plainName(getUser(member.id)?.nickname || member.displayName));
    storeServiceForm(form);
  }
  if (expired && member.nickname === form.leaveNick && member.roles.cache.has(settings().baseRoleId)) {
    await member.setNickname(form.nickname ?? null, "Окончание отпуска");
  }
  if (!expired) {
    if (!member.roles.cache.has(role.id)) await member.roles.add(role, "Начало отпуска");
    const storedName = getUser(member.id)?.nickname;
    const base = storedName && storedName !== "Не указан" ? storedName : form.nickname || member.user.username;
    const desired = leaveNickname(form.end, plainName(base));
    if (member.nickname !== desired) {
      if (form.state === "active" && member.nickname !== form.leaveNick && !member.nickname?.startsWith("Отпуск до ")) {
        form.nickname = member.nickname;
      }
      form.leaveNick = desired;
      storeServiceForm(form);
      await member.setNickname(desired, "Отпуск");
    }
  } else if (!form.hadRole && member.roles.cache.has(role.id)) {
    await member.roles.remove(role, "Окончание отпуска");
  }
  if (!expired && form.state === "active") return;
  form.state = expired ? "finished" : "active";
  storeServiceForm(form);
}

export async function syncLeaves(guild: Guild) {
  for (const row of liveLeaves()) {
    if (row.start! > Date.now()) continue;
    const unlock = await tryLock("service:" + row.author);
    if (!unlock) continue;
    try {
      const current = serviceForm(row.id);
      if (current && ["scheduled", "active"].includes(current.state)) await syncLeave(guild, current);
    } catch (error) {
      logger.exception("Ошибка отпуска " + row.id, error);
    } finally {
      unlock();
    }
  }
}

async function refreshServiceCard(message: import("discord.js").Message, f: ServiceForm) {
  const data = message.components.map(component => component.toJSON());
  const container = data.find(item => item.type === 17);
  const gallery = container?.components.find(item => item.type === 12);
  const url = gallery?.items[0]?.media.url ?? message.attachments.first()?.url;
  const files = [];
  if (f.kind === "plates") {
    if (!url || !url.startsWith("https://cdn.discordapp.com/attachments/" + message.channelId + "/")) {
      throw new Error("Фото автомобиля отсутствует в карточке");
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: "error" });
    if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) {
      throw new Error("Не удалось получить фотографию из Discord");
    }
    const attachment = Buffer.from(await response.arrayBuffer());
    if (!attachment.length || attachment.length > 10_000_000) throw new Error("Недопустимый размер фото");
    files.push({attachment, name:"car.jpg"});
  }
  await message.edit({ components: [renderService(f)], files, allowedMentions: { parse: [] } });
}

async function review(i: AppInteraction, approve: boolean) {
  if (!i.isButton() || !i.inCachedGuild() || i.message.author.id !== i.client.user.id) return;
  await deferV2(i);
  const initial = serviceForm(i.message.id);
  if (!initial || initial.author === i.user.id || i.channelId !== reviewChannel(initial.kind)) {
    return replyText(i, "Проверьте канал. Рассматривать собственную заявку нельзя.");
  }
  const release = await tryLock("service:" + initial.author);
  if (!release) return replyText(i, "Заявку уже обрабатывают.");
  try {
    const f = serviceForm(initial.id);
    if (!f) return replyText(i, "Заявка не найдена.");
    const actor = i.member;
    const target = await i.guild.members.fetch({ user: f.author, force: true }).catch(() => null);
    const chief =
      !["ticket", "plates"].includes(f.kind) &&
      f.roles.some((id) => actor.roles.cache.has(id) && (!target || chiefs(target).includes(id)));
    const allowed =
      isSenior(actor) ||
      (["ticket", "plates"].includes(f.kind) && f.users.includes(actor.id)) ||
      chief ||
      (f.kind === "stock" && restrictedItems(f.items ?? "") && f.roles.some(id => actor.roles.cache.has(id))) ||
      (["ticket", "plates"].includes(f.kind) && f.roles.some((id) => actor.roles.cache.has(id)));
    if (!allowed || blacklistBlockMessage(actor.id)) {
      logAccess("review:"+f.kind,actor.id,false,f.author);
      securityEvent("review_denied", {actor:actor.id, target:f.author, kind:f.kind, message:f.id});
      return replyText(i, "Недостаточно прав для рассмотрения.");
    }
    if (f.state !== "pending") {
      await refreshServiceCard(i.message, f);
      return replyText(i, "Решение уже принято. Карточка обновлена.");
    }
    if (f.kind==="stock" && operationPending("stock:"+f.id)) return replyText(i,"Выдача требует сверки с аудитом склада.");
    if (approve && (!target || refusal(target, f.kind)))
      return replyText(i, "У заявителя больше нет доступа. Проверьте его роли.");
    if (approve && f.end && f.end <= Date.now()) return replyText(i, "Запрошенный период уже завершился.");
    if (approve && vacation(f.kind)) {
      if (
        liveLeaves().some((other) => other.author === f.author && other.start! < f.end! && f.start! < other.end!)
      ) {
        return replyText(i, "На этот период уже одобрен отпуск.");
      }
      const role = i.guild.roles.cache.get(settings().services.leaveRole);
      if (!target?.manageable || !role || !roleCanBeGranted(i.guild.members.me, role)) {
        return replyText(i, "Бот не может назначить отпуск. Проверьте иерархию ролей.");
      }
    }
    if (approve && f.kind === "stock") {
      const rules = await stockRules(target!);
      const error = stockError(rules, f.items ?? "", lastNatoIssue(f.author), [...actor.roles.cache.keys()]);
      if (error) return replyText(i, error);
      if (lastStockIssue(f.author) + rules.hours * HOUR > Date.now()) {
        return replyText(
          i,
          "С момента последней выдачи со склада ещё не прошёл установленный интервал.",
        );
      }
      const audit = await resolveTextChannel(i.guild, settings().services.audit);
      if (!audit) return replyText(i, "Аудит недоступен. Выдача остановлена.");
      if (!beginOperation("stock:"+f.id,"stock",f.author,actor.id))
        return replyText(i,"Выдача уже начата. Сверьте запись в аудите склада.");
      const record = await audit.send({
        components: [
          containerOf(text("# Выдача со склада"), text(auditBody(actor.id, f.author, f.items!, Date.now()))),
        ],
        flags: V2_FLAG,
        allowedMentions: { parse: [] },
        nonce: f.id,
        enforceNonce: true,
      }).catch(error=>{operationFailed("stock:"+f.id,error);throw error;});
      operationSent("stock:"+f.id,record.id);
      f.auditId = record.id;
      f.issuedAt = Date.now();
    }
    f.state = !approve ? "rejected" : vacation(f.kind) ? "scheduled" : "approved";
    if (approve && f.kind === "ticket" && target) {
      const start = currentServiceStart(target.id);
      const rank = rankOf(target);
      if (!start || !rank) return replyText(i, "Не удалось подтвердить срок службы и звание.");
      const user = getUser(target.id);
      f.ticketInfo = {
        name: user?.nickname || f.ticketInfo?.name || plainName(target.displayName),
        number: user?.staticId && user.staticId !== "Не указан" ? user.staticId : f.ticketInfo?.number || "",
        rank, days: Math.floor((Date.now() - start.getTime()) / DAY),
      };
    }
    f.reviewer = actor.id;
    storeServiceForm(f);
    if (approve && f.kind==="stock") completeOperation("stock:"+f.id);
    securityEvent("review", {actor:actor.id, target:f.author, kind:f.kind, message:f.id, state:f.state});
    let response = approve ? "Одобрено." : "Отклонено.";
    if (f.state === "scheduled") {
      try {
        await syncLeave(i.guild, f);
      } catch (error) {
        logger.exception("Назначение отпуска", error);
        response = "Отпуск одобрен. Смена роли или ника не удалась, бот повторит попытку.";
      }
    }
    try {
      await refreshServiceCard(i.message, f);
    } catch (error) {
      logger.exception("Обновление карточки " + f.id, error);
      response += " Решение сохранено. Нажмите кнопку повторно для обновления карточки.";
    }
    if (target) await sendDm(target.user, [containerOf(text("# " + titles[f.kind]), text(response))]);
    if (approve && f.kind === "ticket") {
      return replyV2(i, containerOf(text(response + " После выдачи приложите скриншот военного билета."), proofButton(f.id)));
    }
    await replyText(i, response);
  } finally {
    release();
  }
}

export async function handleServiceInteraction(i: AppInteraction) {
  if (!i.customId.startsWith("service:") || !i.inCachedGuild() || i.guildId !== settings().guildId) return false;
  const [, action] = i.customId.split(":");
  if (action === "proof") {
    await ticketProof(i, i.customId.split(":")[2]);
    return true;
  }
  if (action === "yes" || action === "no") {
    await review(i, action === "yes");
    return true;
  }
  const kind = serviceKinds.find((k) => k === action);
  if (!kind || i.channelId !== settings().services[kind]) return true;
  const error = refusal(i.member, kind);
  if (error) await replyText(i, error);
  else if (i.isButton()) {
    await i.showModal(modalOf(i.customId, titles[kind], formFields(i.member, kind)));
  } else if (i.isModalSubmit()) {
    await deferV2(i);
    const release = await tryLock("service:" + i.user.id);
    if (!release) await replyText(i, "Предыдущее действие ещё выполняется.");
    else {
      try {
        await submit(i, i.member, kind);
      } finally {
        release();
      }
    }
  }
  return true;
}

function proofButton(id: string) {
  return actionRow(button("service:proof:" + id, "Прикрепить скриншот выдачи", ButtonStyle.Primary));
}

export function canAttachTicket(form: ServiceForm, actor: string) {
  return form.kind === "ticket" && form.state === "approved" && !form.auditId &&
    form.reviewer === actor && actor !== form.author;
}

function formatStatic(value: string) {
  return value.replace(/^(\d{3})(\d{3})$/, "$1-$2");
}

export function ticketRecord(f: ServiceForm, issuer: string, issued: number) {
  const info = f.ticketInfo!;
  const days = info.days;
  const unit = days % 100 >= 11 && days % 100 <= 14 ? "дней"
    : days % 10 === 1 ? "день" : [2, 3, 4].includes(days % 10) ? "дня" : "дней";
  return containerOf(text("# Реестр военных билетов"), text([
    `1. **Выдал** · ${issuer} · <@${f.reviewer}>`,
    `2. **Получил** · ${info.name} | ${formatStatic(info.number)} · <@${f.author}>`,
    `3. **Основание** · Звание «${info.rank}», на момент одобрения в ВС РФ ${days} ${unit}.`,
    "4. **Скриншот выдачи** · ниже",
    "5. **Дата выдачи** · " + date(issued),
  ].join("\n"))).addMediaGalleryComponents(new MediaGalleryBuilder().addItems(item => item.setURL("attachment://ticket.jpg")));
}

async function ticketProof(i: AppInteraction, id: string) {
  if (!i.inCachedGuild() || i.channelId !== settings().services.ticket || !/^\d{17,20}$/.test(id))
    return replyText(i, "Откройте исходный рапорт.");
  const initial = serviceForm(id);
  if (!initial || !canAttachTicket(initial, i.user.id) || blacklistBlockMessage(i.user.id)) {
    securityEvent("ticket_proof_denied", {actor:i.user.id, message:id});
    return replyText(i, initial?.auditId ? "Выдача уже зарегистрирована." : "Скриншот прикладывает тот, кто одобрил рапорт.");
  }
  if (!(isSenior(i.member) || initial.users.includes(i.user.id) || initial.roles.some(role=>i.member.roles.cache.has(role))))
    return replyText(i,"Нет действующих полномочий для выдачи.");
  if (i.isButton()) {
    const issuer = getUser(i.user.id);
    const name = issuer?.nickname || plainName(i.member.displayName);
    const number = issuer?.staticId && issuer.staticId !== "Не указан" ? formatStatic(issuer.staticId) : "";
    return i.showModal(modalOf(i.customId, "Выдача военного билета", [
      {customId:"issuer", label:"Ваше имя и фамилия | Статик", value:name + " | " + number, maxLength:100},
      {customId:"photo", label:"Скриншот выдачи военного билета", upload:true, fileTypes:["image"]},
    ]));
  }
  if (!i.isModalSubmit()) return;
  await deferV2(i);
  const release = await tryLock("service:" + initial.author);
  if (!release) return replyText(i, "Рапорт уже обрабатывается.");
  try {
    const f = serviceForm(id);
    if (!f || !canAttachTicket(f, i.user.id)) return replyText(i, "Выдача уже зарегистрирована.");
    if (!f.ticketInfo) return replyText(i, "Не найдены данные рапорта. Обратитесь к администратору.");
    const identity = modalValue(i, "issuer").trim().match(/^([\p{L} '-]+\s[\p{L}'-]+)\s*\|\s*(\d{3}-?\d{3})$/u);
    if (!identity) return replyText(i, "Укажите данные в формате Имя Фамилия | 123-456.");
    const issuer = identity[1].trim() + " | " + formatStatic(identity[2]);
    const registry = await resolveTextChannel(i.guild, settings().services.ticketRegistry);
    if (!registry || registry.permissionsFor(i.guild.roles.everyone)?.has("ViewChannel") !== false)
      return replyText(i, "Закрытый реестр недоступен. Проверьте права канала.");
    const attachment = await uploadedPhoto(i);
    if (!attachment) return replyText(i, "Нужен скриншот до 8 МБ. Повторите загрузку через кнопку на рапорте.");
    const now = Date.now();
    if (!beginOperation("ticket:"+id,"ticket",f.author,i.user.id))
      return replyText(i,"Выдача уже начата. Сверьте запись в реестре.");
    const record = await registry.send({
      components: [ticketRecord(f, issuer, now)], files: [{attachment, name:"ticket.jpg"}],
      flags: V2_FLAG, allowedMentions: {parse: []}, nonce: "vb-" + f.id, enforceNonce:true,
    }).catch(error=>{operationFailed("ticket:"+id,error);throw error;});
    f.auditId = record.id;
    operationSent("ticket:"+id,record.id);
    f.issuedAt = now;
    f.ticketIssuer = issuer;
    storeServiceForm(f);
    completeOperation("ticket:"+id);
    securityEvent("ticket_registered", {actor:i.user.id, target:f.author, message:id, record:record.id});
    try {
      const message = await i.channel!.messages.fetch(id);
      await refreshServiceCard(message, f);
    } catch (error) {
      logger.exception("Обновление рапорта " + id, error);
    }
    await replyText(i, `[Выдача зарегистрирована](${record.url}).`);
  } finally {
    release();
  }
}
