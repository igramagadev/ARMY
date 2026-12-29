import { EXTRA_REPORTS, type ExtraReportKind } from "../utils/reports.js";
import fs from "node:fs";
import dotenv from "dotenv";

if (process.env.NODE_ENV !== "test" && !process.env.NODE_TEST_CONTEXT) {
  dotenv.config();
  for (const key of ["DISCORD_BOT_TOKEN", "REPORT_VISION_KEY"]) {
    const file = process.env[key + "_FILE"];
    if (!file) continue;
    if (fs.statSync(file).mode & 0o077) throw Error("Проверьте права файла " + key);
    process.env[key] = fs.readFileSync(file, "utf8").trim();
  }
}

const DEFAULT_ROLES_TO_CLEANUP = [
  "Рядовой", "Ефрейтор", "Младший сержант", "Сержант", "Старший сержант",
  "Старшина", "Прапорщик", "Старший прапорщик", "Младший лейтенант", "Лейтенант",
  "Старший лейтенант", "Капитан", "Майор", "Подполковник", "Полковник", "Генерал-майор",
];

const DEFAULT_APPLICATION_METHODS: Record<string, string> = {
  "Собеседование": "",
  "Электронная заявка": "",
  "По КМБ": "",
  "Восстановление": "",
  "Перевод": "",
};

const DEFAULT_AUDIT_ACTIONS: Record<string, string> = {
  "Принять": "",
  "Уволить": "",
  "Понизить": "",
  "Повысить": "",
};

export const DEPARTMENT_DESTINATIONS = {
  vp: "Военная полиция",
  sso: "Силы специальных операций",
  roio: "Рота охраны и обеспечения",
  vk: "Военный комиссариат",
  med: "Медицинская рота",
} as const;

export type DepartmentDestination = keyof typeof DEPARTMENT_DESTINATIONS;

export const MIN_MANAGE_RANK = "Капитан";
export const SERGEANT_RANK = "Сержант";
export const ACCENT = 0x2c2f33;

function rawEnv(name: string): string {
  return (process.env[name] ?? "").trim();
}

function textList(name: string, fallback: string[]): string[] {
  const raw = rawEnv(name);
  if (!raw) return [...fallback];
  return raw.split(",").map((item) => item.trim()).filter(Boolean);
}

function idList(name: string): string[] {
  const raw = rawEnv(name);
  if (!raw) return [];
  const values: string[] = [];
  for (const item of raw.split(",")) {
    const piece = item.trim();
    if (!piece) continue;
    if (!/^\d+$/.test(piece)) {
      throw new Error(`Переменная ${name} должна содержать список чисел, получено: ${raw}`);
    }
    values.push(piece);
  }
  return values;
}

function idEnv(name: string): string {
  const raw = rawEnv(name);
  if (!raw) return "";
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Переменная ${name} должна быть числом, получено: ${JSON.stringify(raw)}`);
  }
  return raw;
}

function intEnv(name: string, fallback: number): number {
  const raw = rawEnv(name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new Error(`Переменная ${name} должна быть числом, получено: ${JSON.stringify(raw)}`);
  }
  return value;
}

function stringMap(name: string, fallback: Record<string, string>): Record<string, string> {
  const raw = rawEnv(name);
  if (!raw) return { ...fallback };
  const result: Record<string, string> = {};
  for (const item of raw.split(",")) {
    const index = item.indexOf(":");
    if (index < 0) continue;
    const nameKey = item.slice(0, index).trim();
    if (!nameKey) continue;
    result[nameKey] = item.slice(index + 1).trim();
  }
  return result;
}

function idMap(name: string): Record<string, string> {
  const raw = rawEnv(name);
  if (!raw) return {};
  const result: Record<string, string> = {};
  for (const item of raw.split(",")) {
    const index = item.indexOf(":");
    if (index < 0) continue;
    const nameKey = item.slice(0, index).trim();
    const id = item.slice(index + 1).trim();
    if (!nameKey) continue;
    if (!/^\d+$/.test(id)) {
      throw new Error(`Переменная ${name}: значение ${JSON.stringify(id)} для ключа ${JSON.stringify(nameKey)} должно быть числом`);
    }
    result[nameKey] = id;
  }
  return result;
}

function serviceSettings() {
  return {
    stock: idEnv("STOCK_PANEL_ID"),
    stockReview: idEnv("STOCK_REQUEST_ID"),
    audit: idEnv("STOCK_AUDIT_ID"),
    memo: idEnv("STOCK_MEMO_ID"),
    pass: idEnv("PASS_PANEL_ID") || idEnv("PASS_REQUEST_CHANNEL_ID"),
    timeOff: idEnv("TIME_OFF_ID"),
    ic: idEnv("IC_LEAVE_ID"),
    ooc: idEnv("OOC_LEAVE_ID"),
    plates: idEnv("PLATES_ID"),
    ticket: idEnv("MILITARY_CARD_ID"),
    ticketRegistry: idEnv("MILITARY_CARD_REGISTRY_ID"),
    leaveRole: idEnv("LEAVE_ROLE_ID"),
    deputy: idEnv("FIRST_DEPUTY_ROLE_ID"),
    staff: idEnv("CHIEF_STAFF_ROLE_ID"),
    commandant: idEnv("COMMANDANT_ROLE_ID"),
    recruitment: idEnv("VK_RECRUIT_ROLE_ID"),
    traffic: idEnv("TRAFFIC_USER_ID"),
    plateUsers: idList("PLATES_USER_IDS"),
    ticketUsers: idList("TICKET_USER_IDS"),
  };
}

export interface Settings {
  discordToken: string;
  guildId: string;
  applicationPanelChannelId: string;
  applicationReviewChannelId: string;
  resignationPanelChannelId: string;
  resignationReviewChannelId: string;
  auditPanelChannelId: string;
  auditLogChannelId: string;
  blacklistChannelId: string;
  blacklistRosterChannelId: string;
  blacklistPingRoles: string[];
  staffRequestsPanelChannelId: string;
  staffRequestsChannelId: string;
  rosterChannelId: string;
  developerId: string;
  questionChannelId: string;
  services: ReturnType<typeof serviceSettings>;
  passRequestChannelId: string;
  passApprovedChannelId: string;
  vvkReportChannelId: string;
  supplyReportChannelId: string;
  supplyRequestPanelId: string;
  supplyRequestChannelId: string;
  supplyRequestManagerRoleIds: string[];
  supplyRequestMentionRoleId: string;
  extraReportChannelIds: Record<ExtraReportKind, string>;
  reportVisionKey: string;
  reportVisionModel: string;
  commandChiefRoleId: string;
  commandDeputyRoleIds: string[];
  leaderId: string;
  ssRoleIds: string[];
  baseRoleId: string;
  cadetRoleId: string;
  contractRoleId: string;
  firedRoleId: string;
  blacklistRoleId: string;
  recertificationRoleId: string;
  dividerPositionId: string;
  dividerDepartmentId: string;
  dividerRankId: string;
  dividerAccessId: string;
  protectedRoleIds: string[];
  buttonCooldownSeconds: number;
  applicationDailyLimit: number;
  resignationDailyLimit: number;
  staffRequestDailyLimit: number;
  passDailyLimit: number;
  rolesToCleanupNames: string[];
  ranks: string[];
  positionRoleIds: Record<string, string>;
  applicationMethods: Record<string, string>;
  auditActions: Record<string, string>;
  rolesToCleanupIds: string[];
  ranksMap: Record<string, string>;
  departmentRoleIds: Record<string, string>;
  departmentApplicationPanelId: string;
  departmentTransferPanelId: string;
  departmentTransferChannelId: string;
  departmentReviewChannelIds: Record<DepartmentDestination, string>;
  departmentRecipientRoleIds: Record<DepartmentDestination, string[]>;
  startupErrors(): string[];
  validate(): string[];
}

let current: Settings | null = null;

export function loadSettings(): Settings {
  const rolesToCleanupIds = idList("ROLES_TO_CLEANUP_IDS");
  const recertificationRoleId = idEnv("RECERTIFICATION_ROLE_ID");
  if (recertificationRoleId && !rolesToCleanupIds.includes(recertificationRoleId)) {
    rolesToCleanupIds.push(recertificationRoleId);
  }
  const loaded: Settings = {
    discordToken: process.env.DISCORD_BOT_TOKEN?.trim() ?? "",
    guildId: idEnv("GUILD_ID"),
    applicationPanelChannelId: idEnv("APPLICATION_PANEL_CHANNEL_ID"),
    applicationReviewChannelId: idEnv("APPLICATION_REVIEW_CHANNEL_ID"),
    resignationPanelChannelId: idEnv("RESIGNATION_PANEL_CHANNEL_ID"),
    resignationReviewChannelId: idEnv("RESIGNATION_REVIEW_CHANNEL_ID"),
    auditPanelChannelId: idEnv("AUDIT_PANEL_CHANNEL_ID"),
    auditLogChannelId: idEnv("AUDIT_LOG_CHANNEL_ID"),
    blacklistChannelId: idEnv("BLACKLIST_CHANNEL_ID"),
    blacklistRosterChannelId: idEnv("BLACKLIST_ROSTER_CHANNEL_ID"),
    blacklistPingRoles: idList("BLACKLIST_PING_ROLES"),
    staffRequestsPanelChannelId: idEnv("STAFF_REQUESTS_PANEL_CHANNEL_ID"),
    staffRequestsChannelId: idEnv("STAFF_REQUESTS_CHANNEL_ID"),
    rosterChannelId: idEnv("ROSTER_CHANNEL_ID"),
    developerId: idEnv("DEVELOPER_ID"),
    questionChannelId: idEnv("QUESTION_CHANNEL_ID"),
    services: serviceSettings(),
    passRequestChannelId: idEnv("PASS_REQUEST_CHANNEL_ID"),
    passApprovedChannelId: idEnv("PASS_APPROVED_CHANNEL_ID"),
    vvkReportChannelId: idEnv("REPORT_VVK_CHANNEL_ID"),
    supplyReportChannelId: idEnv("REPORT_SUPPLY_CHANNEL_ID"),
    supplyRequestPanelId: idEnv("SUPPLY_REQUEST_PANEL_ID"),
    supplyRequestChannelId: idEnv("SUPPLY_REQUEST_CHANNEL_ID"),
    supplyRequestManagerRoleIds: idList("SUPPLY_REQUEST_MANAGER_ROLE_IDS"),
    supplyRequestMentionRoleId: idEnv("SUPPLY_REQUEST_MENTION_ROLE_ID"),
    extraReportChannelIds: Object.fromEntries(
      Object.keys(EXTRA_REPORTS).map((kind) => [kind, idEnv(`REPORT_${kind.toUpperCase()}_CHANNEL_ID`)]),
    ) as Record<ExtraReportKind, string>,
    reportVisionKey: rawEnv("REPORT_VISION_KEY"),
    reportVisionModel: rawEnv("REPORT_VISION_MODEL") || "gemini-2.5-flash",
    commandChiefRoleId: idEnv("COMMAND_CHIEF_ROLE_ID"),
    commandDeputyRoleIds: idList("COMMAND_DEPUTY_ROLE_ID"),
    leaderId: idEnv("LEADER_ID"),
    ssRoleIds: idList("SS_ROLE_ID"),
    baseRoleId: idEnv("BASE_ROLE_ID"),
    cadetRoleId: idEnv("CADET_ROLE_ID"),
    contractRoleId: idEnv("CONTRACT_ROLE_ID"),
    firedRoleId: idEnv("FIRED_ROLE_ID"),
    blacklistRoleId: idEnv("BLACKLIST_ROLE_ID"),
    recertificationRoleId,
    dividerPositionId: idEnv("DIVIDER_POSITION_ID"),
    dividerDepartmentId: idEnv("DIVIDER_DEPARTMENT_ID"),
    dividerRankId: idEnv("DIVIDER_RANK_ID"),
    dividerAccessId: idEnv("DIVIDER_ACCESS_ID"),
    protectedRoleIds: idList("PROTECTED_ROLE_IDS"),
    buttonCooldownSeconds: intEnv("BUTTON_COOLDOWN_SECONDS", 3) || 3,
    applicationDailyLimit: intEnv("APPLICATION_DAILY_LIMIT", 3),
    resignationDailyLimit: intEnv("RESIGNATION_DAILY_LIMIT", 2),
    staffRequestDailyLimit: intEnv("STAFF_REQUEST_DAILY_LIMIT", 20),
    passDailyLimit: intEnv("PASS_DAILY_LIMIT", 10),
    rolesToCleanupNames: textList("ROLES_TO_CLEANUP_NAMES", DEFAULT_ROLES_TO_CLEANUP),
    ranks: textList("RANKS", []),
    positionRoleIds: idMap("POSITION_ROLE_IDS"),
    applicationMethods: stringMap("APPLICATION_METHODS", DEFAULT_APPLICATION_METHODS),
    auditActions: stringMap("AUDIT_ACTIONS", DEFAULT_AUDIT_ACTIONS),
    rolesToCleanupIds,
    ranksMap: idMap("RANKS_MAP"),
    departmentRoleIds: idMap("DEPARTMENT_ROLE_IDS"),
    departmentApplicationPanelId: idEnv("DEPARTMENT_APPLICATION_PANEL_ID"),
    departmentTransferPanelId: idEnv("DEPARTMENT_TRANSFER_PANEL_ID"),
    departmentTransferChannelId: idEnv("DEPARTMENT_TRANSFER_CHANNEL_ID"),
    departmentReviewChannelIds: Object.fromEntries(
      Object.keys(DEPARTMENT_DESTINATIONS).map((key) => [key, idEnv(`DEPARTMENT_REVIEW_${key.toUpperCase()}_CHANNEL_ID`)]),
    ) as Record<DepartmentDestination, string>,
    departmentRecipientRoleIds: Object.fromEntries(
      Object.keys(DEPARTMENT_DESTINATIONS).map((key) => [key, idList(`DEPARTMENT_${key.toUpperCase()}_RECIPIENT_ROLE_IDS`)]),
    ) as Record<DepartmentDestination, string[]>,
    startupErrors() {
      const errors: string[] = [];
      if (this.services.ticket && (!this.services.ticketRegistry || this.services.ticketRegistry===this.services.ticket))
        errors.push("Нужен отдельный закрытый реестр MILITARY_CARD_REGISTRY_ID");
      if (!this.discordToken) errors.push("DISCORD_BOT_TOKEN не задан");
      if (!this.guildId) errors.push("GUILD_ID не задан — бот не знает, какой сервер обслуживать");
      if (!this.auditPanelChannelId) errors.push("AUDIT_PANEL_CHANNEL_ID не задан");
      if (!this.auditLogChannelId) errors.push("AUDIT_LOG_CHANNEL_ID не задан");
      if (!this.baseRoleId) errors.push("BASE_ROLE_ID не задан");
      if (this.ssRoleIds.length === 0 && !this.leaderId) errors.push("Нужен SS_ROLE_ID или LEADER_ID");
      if (this.ranks.length === 0) errors.push("RANKS не задан");
      if (Object.keys(this.ranksMap).length === 0) errors.push("RANKS_MAP не задан");
      return errors;
    },
    validate() {
      const warnings: string[] = [];
      if (!this.guildId) warnings.push("GUILD_ID не задан");
      if (!this.discordToken) warnings.push("DISCORD_BOT_TOKEN не задан");
      if (!this.applicationPanelChannelId) warnings.push("APPLICATION_PANEL_CHANNEL_ID не задан");
      if (!this.applicationReviewChannelId) warnings.push("APPLICATION_REVIEW_CHANNEL_ID не задан");
      if (!this.resignationPanelChannelId) warnings.push("RESIGNATION_PANEL_CHANNEL_ID не задан");
      if (!this.resignationReviewChannelId) warnings.push("RESIGNATION_REVIEW_CHANNEL_ID не задан");
      if (!this.auditPanelChannelId) warnings.push("AUDIT_PANEL_CHANNEL_ID не задан");
      if (!this.auditLogChannelId) warnings.push("AUDIT_LOG_CHANNEL_ID не задан");
      if (!this.baseRoleId) warnings.push("BASE_ROLE_ID не задан");
      if (!this.cadetRoleId) warnings.push("CADET_ROLE_ID не задан");
      if (!this.recertificationRoleId) warnings.push("RECERTIFICATION_ROLE_ID не задан");
      if (this.ssRoleIds.length === 0) warnings.push("SS_ROLE_ID не задан");
      if (!this.blacklistRoleId) warnings.push("BLACKLIST_ROLE_ID не задан — роль ЧС не будет выдаваться");
      if (this.ranks.length === 0) warnings.push("RANKS не задан — повышение и понижение не смогут определить звание");
      if (Object.keys(this.ranksMap).length === 0) warnings.push("RANKS_MAP не задан — бот не найдёт роли званий");
      if (!this.developerId) warnings.push("DEVELOPER_ID не задан — ошибки не придут разработчику в личку");
      if (!this.questionChannelId) warnings.push("QUESTION_CHANNEL_ID не задан — команда /вопрос не работает");
      if (!this.passRequestChannelId) warnings.push("PASS_REQUEST_CHANNEL_ID не задан — запросы допуска не принимаются");
      if (!this.passApprovedChannelId) warnings.push("PASS_APPROVED_CHANNEL_ID не задан — одобренные допуска не публикуются");
      if (this.passRequestChannelId && this.passRequestChannelId === this.passApprovedChannelId) warnings.push("Каналы запроса и одобренных допусков совпадают");
      if (!this.vvkReportChannelId) warnings.push("REPORT_VVK_CHANNEL_ID не задан — отчёты по ВВК и присяге не принимаются");
      if (!this.supplyReportChannelId) warnings.push("REPORT_SUPPLY_CHANNEL_ID не задан — отчёты по поставкам не принимаются");
      if (this.vvkReportChannelId && this.vvkReportChannelId === this.supplyReportChannelId) warnings.push("Каналы ВВК/присяги и поставок совпадают");
      if (!this.reportVisionKey) warnings.push("REPORT_VISION_KEY не задан — скрины отчётов не проверяются");
      if (!this.commandChiefRoleId) warnings.push("COMMAND_CHIEF_ROLE_ID не задан — вопрос руководству ВС РФ не отметит командира");
      if (this.commandDeputyRoleIds.length === 0) warnings.push("COMMAND_DEPUTY_ROLE_ID не задан — вопрос руководству ВС РФ не отметит заместителей");
      return warnings;
    },
  };
  current = loaded;
  return loaded;
}

export function settings(): Settings {
  return current ?? loadSettings();
}
