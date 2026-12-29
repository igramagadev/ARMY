import { settings } from "../config/settings.js";
import { DatabaseCheckError, countRecent, getLastPromotionTime, isBlacklisted } from "../database/db.js";
import { promotionCooldownDeadline } from "./time.js";

const MENTION_MARKUP = /<@[!&]?[0-9]+>/g;
const HIDDEN_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f\u200c-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const BLOCKED_SCHEMES = new Set(["javascript", "data", "file", "vbscript", "ftp"]);
const MAX_URL_LENGTH = 2048;

export const HOLDING_DEPARTMENT = "Временно без подразделения";

const JUNIOR_SERGEANT = new Set(["младший сержант", "мл.сержант", "мл. сержант"]);

const RANK_ALIASES: Record<string, string> = {
  "ефр.": "ефрейтор",
  "мл. сержант": "младший сержант",
  "мл.сержант": "младший сержант",
  "ст. сержант": "старший сержант",
  "ст.сержант": "старший сержант",
  "ст. прапорщик": "старший прапорщик",
  "ст.прапорщик": "старший прапорщик",
  "мл. лейтенант": "младший лейтенант",
  "мл.лейтенант": "младший лейтенант",
  "ст. лейтенант": "старший лейтенант",
  "ст.лейтенант": "старший лейтенант",
};

const PERMANENT_DURATIONS = new Set(["", "навсегда", "перманентно", "вечно", "бессрочно", "-", "нет"]);
const MAX_BLACKLIST_SPAN = 3650 * 24 * 60 * 60 * 1000;

const MODAL_CACHE_TTL = 1800;
const MODAL_CACHE_MAX = 1000;
const modalCache = new Map<string, { ts: number; modals: Record<string, Record<string, string>> }>();

export function sanitizeUserText(text: string): string {
  const cleaned = (text ?? "").replace(HIDDEN_CHARS, "").replaceAll("`", "");
  return cleaned
    .replace(MENTION_MARKUP, (match) => match.replace("@", "@\u200b"))
    .replaceAll("@everyone", "@\u200beveryone")
    .replaceAll("@here", "@\u200bhere")
    .trim();
}

export function validateDocsUrl(url: string): boolean {
  const value = (url ?? "").trim();
  if (!value || value.length > MAX_URL_LENGTH) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!parsed.hostname || !parsed.hostname.includes(".")) return false;
  const lower = value.toLowerCase();
  for (const scheme of BLOCKED_SCHEMES) {
    if (lower.includes(`${scheme}:`)) return false;
  }
  return true;
}

export function plainName(name: string): string {
  let text = (name ?? "").trim();
  if (text.includes(" | ")) text = text.slice(text.lastIndexOf(" | ") + 3).trim();
  return text || "Сотрудник";
}

export function statusNick(prefix: string, name: string): string {
  const base = plainName(name);
  const nick = `${prefix} | ${base}`;
  if (nick.length <= 32) return nick;
  const room = 32 - prefix.length - 3;
  if (room > 0) return `${prefix} | ${base.slice(0, room)}`;
  return prefix.slice(0, 32);
}

export function discordReason(action: string, actorId: string, targetId = ""): string {
  const text = targetId ? `${action} actor:${actorId} target:${targetId}` : `${action} actor:${actorId}`;
  return text.slice(0, 512);
}

export function canonicalDept(name: string | null | undefined): string {
  const cleaned = (name ?? "").trim();
  if (!cleaned) return "Нет";
  const folded = cleaned.toLocaleLowerCase("ru");
  if (folded === "вбп" || folded === HOLDING_DEPARTMENT.toLocaleLowerCase("ru")) return HOLDING_DEPARTMENT;
  for (const key of Object.keys(settings().departmentRoleIds)) {
    const keyFolded = key.toLocaleLowerCase("ru");
    if (keyFolded === folded || keyFolded.startsWith(`${folded} (`)) return key;
  }
  return cleaned;
}

export function isVkSubDepartment(name: string): boolean {
  const folded = name.toLocaleLowerCase("ru");
  return folded.includes("отдел по призыву") || folded.includes("отдел по кадровой работе") || folded.includes("подотдел вк");
}

export function resolveDepartmentRoleIds(name: string | null | undefined): string[] {
  if (!name) return [];
  const canon = canonicalDept(name);
  const direct = settings().departmentRoleIds[canon] ?? settings().departmentRoleIds[name] ?? "";
  const ids = direct ? [direct] : [];
  if (isVkSubDepartment(canon)) {
    const vkId = settings().departmentRoleIds["Военный комиссариат"] ?? "";
    if (vkId && !ids.includes(vkId)) ids.push(vkId);
  }
  return ids;
}

export function resolveDepartmentRoleId(name: string | null | undefined): string | null {
  return resolveDepartmentRoleIds(name)[0] ?? null;
}

export function listDepartments(): string[] {
  const seen: string[] = [];
  for (const name of Object.keys(settings().departmentRoleIds)) {
    const canon = canonicalDept(name);
    if (!canon || canon === "Нет" || seen.includes(canon)) continue;
    seen.push(canon);
  }
  return seen;
}

export function canonicalRank(rankName: string | null | undefined): string | null {
  let cleaned = (rankName ?? "").trim().toLocaleLowerCase("ru");
  if (!cleaned) return null;
  cleaned = RANK_ALIASES[cleaned] ?? cleaned;
  for (const rank of settings().ranks) {
    if (rank.trim().toLocaleLowerCase("ru") === cleaned) return rank;
  }
  return null;
}

export function getRankIndex(rankName: string): number {
  const official = canonicalRank(rankName);
  if (!official) return -1;
  return settings().ranks.indexOf(official);
}

export function officialMethod(value: string): string | null {
  const cleaned = (value ?? "").trim();
  if (!cleaned) return null;
  for (const name of Object.keys(settings().applicationMethods)) {
    if (name.toLocaleLowerCase("ru") === cleaned.toLocaleLowerCase("ru")) return name;
  }
  return null;
}

export function rankCeilingRefusal(
  actorIndex: number,
  targetIndex: number,
  actorIsLeader: boolean,
  targetIsLeader: boolean,
): string | null {
  if (targetIsLeader && !actorIsLeader) return "Лидер защищён от увольнения и чёрного списка.";
  if (actorIsLeader) return null;
  if (actorIndex < 0) return "У вас нет роли звания. Действие остановлено.";
  if (targetIndex > actorIndex) return "Нельзя применить взыскание к званию выше своего.";
  return null;
}

export function blacklistBlockMessage(userId: string): string | null {
  try {
    if (isBlacklisted(userId)) return "Пользователь в Чёрном Списке. Обработка остановлена.";
  } catch (error) {
    if (error instanceof DatabaseCheckError) return "Не удалось проверить чёрный список. Действие остановлено.";
    throw error;
  }
  return null;
}

export function intakeLimitMessage(kind: "application" | "resignation" | "staff" | "pass", userId: string): string | null {
  const limits = {
    application: settings().applicationDailyLimit,
    resignation: settings().resignationDailyLimit,
    staff: settings().staffRequestDailyLimit,
    pass: settings().passDailyLimit,
  };
  const limit = limits[kind] ?? 0;
  if (limit <= 0) return null;
  let count = 0;
  try {
    count = countRecent(kind, userId, 24);
  } catch (error) {
    if (error instanceof DatabaseCheckError) return "Не удалось проверить лимит отправок. Действие остановлено.";
    throw error;
  }
  if (count >= limit) return `Лимит на 24 часа исчерпан (${limit}).`;
  return null;
}

export function promotionCooldownNotice(userId: string, rank: string): string {
  let lastPromo: Date | null;
  try {
    lastPromo = getLastPromotionTime(userId);
  } catch (error) {
    if (error instanceof DatabaseCheckError) return "Не удалось проверить кулдаун повышения. Действие остановлено.";
    throw error;
  }
  if (!lastPromo) return "";
  const deadline = promotionCooldownDeadline(lastPromo, rank, settings().ranks);
  if (!deadline) return "";
  const stamp = Math.floor(deadline.getTime() / 1000);
  return [
    "### Кулдаун",
    "У сотрудника действует **1КД**.",
    `Обычный срок — после полуночи, <t:${stamp}:t> МСК · <t:${stamp}:R>.`,
    "Вы уверены, что хотите повысить сейчас?",
  ].join("\n");
}

export function isPromotionCheckError(notice: string): boolean {
  return notice.startsWith("Не удалось проверить кулдаун");
}

export function cleanRoleName(name: string): string {
  return name.replace(/^\[.*?\]\s*/, "");
}

function departmentPosition(dept: string, rankLower: string): string | null {
  const folded = dept.toLocaleLowerCase("ru");
  const isJunior = ["младший сержант", "сержант", "старший сержант"].includes(rankLower);
  const isMid = ["старшина", "прапорщик", "старший прапорщик"].includes(rankLower);

  if (folded.includes("медицин")) {
    if (rankLower === "младший сержант" || rankLower === "сержант") return "Стажер Санитара";
    if (rankLower === "старший сержант" || rankLower === "старшина") return "Санитар";
    return isMid ? "Ординатор" : "Старший Ординатор";
  }
  if (folded.includes("комиссариат") || isVkSubDepartment(dept)) {
    if (isJunior) return "Стажёр военного комиссариата";
    return isMid ? "Инструктор военного комиссариата" : "Старший инструктор военного комиссариата";
  }
  if (folded.includes("рота охраны")) {
    return isJunior ? "Стажер роты охраны и обеспечения" : "Сотрудник роты охраны и обеспечения";
  }
  if (folded.includes("специальных операций") || folded === "ссо") {
    return isJunior ? "Стажер ССО" : "Оперативник ССО";
  }
  if (folded.includes("военная полиция") || folded === "вп") {
    if (isJunior) return "Стажер военной полиции";
    return isMid ? "Оперуполномоченный ВП" : "Ст. оперуполномоченный ВП";
  }
  return null;
}

export function getNicknameAndRolesForRank(baseName: string, rank: string, currentDept: string): [string, string | null, string | null] {
  const rankLower = rank.toLocaleLowerCase("ru").trim();
  if (rankLower === "рядовой" || rankLower === "ефрейтор") {
    return [`ВА | ${baseName}`, null, "Военная академия"];
  }

  let dept = canonicalDept(currentDept);
  const folded = dept.toLocaleLowerCase("ru");
  if (dept === "Нет" || folded.includes("академия") || folded.includes("кмб")) dept = HOLDING_DEPARTMENT;

  const position = departmentPosition(dept, rankLower);
  const prefix = dept === HOLDING_DEPARTMENT ? "ВБП" : position ?? rank;
  return [`${prefix} | ${baseName}`, position, dept];
}

const SHORT_PREFIX: Record<string, string> = {
  "Стажер ССО": "Стж. ССО",
  "Оперативник ССО": "Опер. ССО",
  "Стажер Санитара": "Стж. санитара",
  "Старший Ординатор": "Ст. ординатор",
  "Стажёр военного комиссариата": "Стажёр ВК",
  "Инструктор военного комиссариата": "Инструктор ВК",
  "Старший инструктор военного комиссариата": "Ст. инструктор ВК",
  "Стажер роты охраны и обеспечения": "Стажер РОиО",
  "Сотрудник роты охраны и обеспечения": "Сотрудник РОиО",
  "Стажер военной полиции": "Стажер ВП",
  "Оперуполномоченный ВП": "Оперуполномоч. ВП",
  "Ст. оперуполномоченный ВП": "Ст. оперуполн. ВП",
};

export function fitNickname(prefix: string, baseName: string, maxLen = 32): string {
  const name = plainName(baseName).replace(/\s+/gu, " ");
  const full = `${prefix} | ${name}`;
  if (full.length <= Math.min(24, maxLen)) return full;
  const short = SHORT_PREFIX[prefix] ?? prefix;
  const room = maxLen - short.length - 3;
  if (room < 1) return short.slice(0, maxLen);
  if (name.length <= room) return `${short} | ${name}`;
  const [first, ...rest] = name.split(" ");
  const initials = rest.map(word => word[0] + ".").join("");
  const compact = initials && first.length + initials.length + 1 <= room ? first + " " + initials : first;
  return `${short} | ${compact.slice(0, room)}`;
}

export function blacklistDeadline(duration: string): [Date | null, string | null] {
  const raw = (duration ?? "").trim().toLocaleLowerCase("ru");
  if (PERMANENT_DURATIONS.has(raw)) return [null, null];
  const match = /^(\d+)\s*([а-яёa-z]+)/iu.exec(raw);
  if (!match) return [null, "Срок ЧС не распознан. Пример: «15 дней» или «навсегда»."];
  const value = Number(match[1]);
  if (value <= 0 || value > 10000) return [null, "Срок ЧС вне допустимого диапазона."];
  const unit = (match[2] ?? "").toLocaleLowerCase("ru");
  let delta = 0;
  if (unit.startsWith("мин") || unit.startsWith("min") || unit === "м" || unit === "m") delta = value * 60 * 1000;
  else if (unit.startsWith("час") || unit.startsWith("hour") || unit === "ч" || unit === "h") delta = value * 60 * 60 * 1000;
  else if (unit.startsWith("дн") || unit.startsWith("день") || unit.startsWith("дня") || unit.startsWith("day") || unit === "д" || unit === "d") {
    delta = value * 24 * 60 * 60 * 1000;
  } else if (unit.startsWith("нед") || unit.startsWith("week") || unit === "н" || unit === "w") {
    delta = value * 7 * 24 * 60 * 60 * 1000;
  } else if (unit.startsWith("мес") || unit.startsWith("month")) delta = value * 30 * 24 * 60 * 60 * 1000;
  else if (unit.startsWith("год") || unit.startsWith("лет") || unit.startsWith("year") || unit === "г" || unit === "y") {
    delta = value * 365 * 24 * 60 * 60 * 1000;
  } else return [null, "Срок ЧС не распознан. Пример: «15 дней» или «навсегда»."];
  if (delta > MAX_BLACKLIST_SPAN) return [null, "Срок ЧС не может быть больше 10 лет."];
  return [new Date(Date.now() + delta), null];
}

export function wantsBlacklist(value: string): boolean {
  return ["да", "yes", "д", "y", "+", "da"].includes(value.trim().toLocaleLowerCase("ru"));
}

function cleanupModalCache(): void {
  const now = performance.now();
  for (const [userId, entry] of modalCache) {
    if (now - entry.ts > MODAL_CACHE_TTL * 1000) modalCache.delete(userId);
  }
  if (modalCache.size <= MODAL_CACHE_MAX) return;
  const oldest = [...modalCache.entries()].sort((a, b) => a[1].ts - b[1].ts);
  for (const [userId] of oldest.slice(0, modalCache.size - MODAL_CACHE_MAX)) modalCache.delete(userId);
}

export function getCachedVal(userId: string, modalName: string, fieldName: string, fallback = ""): string {
  const entry = modalCache.get(userId);
  if (!entry) return fallback;
  if (performance.now() - entry.ts > MODAL_CACHE_TTL * 1000) {
    modalCache.delete(userId);
    return fallback;
  }
  return entry.modals[modalName]?.[fieldName] ?? fallback;
}

export function setCachedVal(userId: string, modalName: string, fieldName: string, value: string): void {
  cleanupModalCache();
  const entry = modalCache.get(userId) ?? { ts: performance.now(), modals: {} };
  entry.ts = performance.now();
  entry.modals[modalName] ??= {};
  entry.modals[modalName][fieldName] = value;
  modalCache.set(userId, entry);
}

const REQUEST_TTL = 600_000;
const requestSessions = new Map<string, { ts: number; data: Record<string, string> }>();

export function setRequestSession(userId: string, data: Record<string, string>): void {
  const now = performance.now();
  for (const [id, entry] of requestSessions) {
    if (now - entry.ts > REQUEST_TTL) requestSessions.delete(id);
  }
  requestSessions.set(userId, { ts: now, data });
}

export function getRequestSession(userId: string): Record<string, string> | null {
  const entry = requestSessions.get(userId);
  if (!entry) return null;
  if (performance.now() - entry.ts > REQUEST_TTL) {
    requestSessions.delete(userId);
    return null;
  }
  return entry.data;
}

const AUDIT_TTL = 600_000;
const auditSessions = new Map<string, { ts: number; data: Record<string, unknown> }>();

export function setAuditSession(userId: string, guildId: string, data: Record<string, unknown>): void {
  const now = performance.now();
  for (const [key, entry] of auditSessions) {
    if (now - entry.ts > AUDIT_TTL) auditSessions.delete(key);
  }
  data._ts = now;
  auditSessions.set(`${userId}:${guildId}`, { ts: now, data });
}

export function getAuditSession(userId: string, guildId: string): Record<string, unknown> | null {
  const key = `${userId}:${guildId}`;
  const entry = auditSessions.get(key);
  if (!entry) return null;
  if (performance.now() - entry.ts > AUDIT_TTL) {
    auditSessions.delete(key);
    return null;
  }
  return entry.data;
}
