import {
  Guild,
  GuildMember,
  PermissionFlagsBits,
  Role,
  User,
  type GuildTextBasedChannel,
  type Message,
  type MessageMentionOptions,
} from "discord.js";
import { MIN_MANAGE_RANK, settings } from "../config/settings.js";
import { getUser, rememberPosition, liveLeaves, storeServiceForm } from "../database/db.js";
import { createLogger } from "./logger.js";
import {
  canonicalDept,
  canonicalRank,
  cleanRoleName,
  discordReason,
  fitNickname,
  getNicknameAndRolesForRank,
  getRankIndex,
  HOLDING_DEPARTMENT,
  isVkSubDepartment,
  plainName,
  rankCeilingRefusal,
  resolveDepartmentRoleIds,
} from "./personnel.js";
import { containerOf, text, V2_FLAG } from "./ui.js";

const logger = createLogger("bot.helpers");

const DANGEROUS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.MentionEveryone,
];

export function isLeader(userId: string): boolean {
  return Boolean(settings().leaderId) && userId === settings().leaderId;
}

export function isSs(member: GuildMember): boolean {
  return settings().ssRoleIds.some((roleId) => member.roles.cache.has(roleId));
}

export function isSenior(member: GuildMember): boolean {
  return isLeader(member.id) || isSs(member);
}

export function canManageApplications(member: GuildMember): boolean {
  return isSenior(member);
}

export function canManageAudit(member: GuildMember): boolean {
  return isSenior(member);
}

export function canManageResignations(member: GuildMember): boolean {
  return isSenior(member);
}

export function canSubmitRequest(member: GuildMember): boolean {
  const starshina = settings().ranks.indexOf("Старшина");
  if (starshina < 0) return false;
  const allowed = new Set<string>();
  for (const rank of settings().ranks.slice(starshina)) {
    const roleId = settings().ranksMap[rank];
    if (roleId) allowed.add(roleId);
  }
  return member.roles.cache.some((role) => allowed.has(role.id));
}

export function getMemberRankIndex(member: GuildMember, guild: Guild | null = member.guild): number {
  const ranks = settings().ranks;
  for (let index = ranks.length - 1; index >= 0; index -= 1) {
    const roleId = settings().ranksMap[ranks[index] ?? ""];
    if (!roleId || !guild) continue;
    const role = guild.roles.cache.get(roleId);
    if (role && member.roles.cache.has(role.id)) return index;
  }
  return -1;
}

export function memberRankName(member: GuildMember, guild: Guild | null = member.guild): string | null {
  const index = getMemberRankIndex(member, guild);
  if (index < 0) return null;
  return settings().ranks[index] ?? null;
}

export function rankGrantRefusal(member: GuildMember, rankName: string, guild: Guild | null = member.guild): string | null {
  const official = canonicalRank(rankName);
  if (!official) return "Звание не из списка. Роль не выдана.";
  if (isLeader(member.id)) return null;
  const performerIndex = getMemberRankIndex(member, guild);
  if (performerIndex < 0) return "У вас нет роли звания. Выдать роль нельзя.";
  if (getRankIndex(official) > performerIndex) return "Нельзя выдать звание выше своего.";
  return null;
}

export function punitiveRefusal(
  actor: GuildMember,
  guild: Guild | null,
  target: GuildMember | null,
  targetId: string,
  storedRank?: string | null,
): string | null {
  const actorIndex = guild ? getMemberRankIndex(actor, guild) : -1;
  let targetIndex = target && guild ? getMemberRankIndex(target, guild) : -1;
  if (targetIndex < 0 && storedRank) targetIndex = getRankIndex(storedRank);
  return rankCeilingRefusal(actorIndex, targetIndex, isLeader(actor.id), Boolean(settings().leaderId) && targetId === settings().leaderId);
}

export function employeeRefusal(
  member: GuildMember | null,
  userDb: { status?: string } | null,
  selfTarget: boolean,
): string | null {
  let employed = Boolean(userDb) && (userDb?.status ?? "") === "active";
  const roles = member ? [...member.roles.cache.keys()] : [];
  if (employed && settings().firedRoleId && roles.includes(settings().firedRoleId)) employed = false;
  if (employed && settings().baseRoleId && !roles.includes(settings().baseRoleId)) employed = false;
  if (employed && member == null) employed = false;
  if (employed) return null;
  return selfTarget ? "Вы не являетесь сотрудником." : "Он не является сотрудником.";
}

export function getStaffTitle(member: GuildMember, guild: Guild): string {
  for (let index = settings().ranks.length - 1; index >= 0; index -= 1) {
    const rankName = settings().ranks[index] ?? "";
    const roleId = settings().ranksMap[rankName];
    if (!roleId) continue;
    const role = guild.roles.cache.get(roleId);
    if (role && member.roles.cache.has(role.id)) return `${rankName} ${member.displayName}`;
  }
  return member.displayName;
}

export function memberDepartment(member: GuildMember, guild: Guild): string {
  let holding: string | null = null;
  let fallback: string | null = null;
  for (const [deptName, roleId] of Object.entries(settings().departmentRoleIds)) {
    const role = guild.roles.cache.get(roleId);
    if (!role || !member.roles.cache.has(role.id)) continue;
    const canon = canonicalDept(deptName);
    if (canon === HOLDING_DEPARTMENT) {
      holding = canon;
      continue;
    }
    if (isVkSubDepartment(canon)) return canon;
    fallback ??= canon;
  }
  return fallback ?? holding ?? "Нет";
}

export function canManageRole(botMember: GuildMember | null, role: Role | null): boolean {
  if (!role || !botMember) return false;
  return botMember.roles.highest.position > role.position;
}

export function isProtectedRole(role: Role): boolean {
  if (settings().ssRoleIds.includes(role.id)) return true;
  if (settings().protectedRoleIds.includes(role.id)) return true;
  return DANGEROUS.some((flag) => role.permissions.has(flag));
}

export function roleCanBeGranted(botMember: GuildMember | null, role: Role | null): boolean {
  return canManageRole(botMember, role) && role != null && !isProtectedRole(role);
}

export function findRankRole(guild: Guild, rankName: string): Role | null {
  const official = canonicalRank(rankName);
  if (!official) return null;
  const roleId = settings().ranksMap[official];
  if (!roleId) return null;
  return guild.roles.cache.get(roleId) ?? null;
}

export function serviceRoleIds(): Set<string> {
  const roleIds = new Set<string>(settings().rolesToCleanupIds);
  for (const roleId of Object.values(settings().departmentRoleIds)) roleIds.add(roleId);
  for (const roleId of Object.values(settings().ranksMap)) roleIds.add(roleId);
  for (const roleId of Object.values(settings().positionRoleIds)) roleIds.add(roleId);
  for (const roleId of [
    settings().dividerPositionId,
    settings().dividerDepartmentId,
    settings().dividerRankId,
    settings().dividerAccessId,
    settings().baseRoleId,
    settings().cadetRoleId,
    settings().contractRoleId,
    settings().recertificationRoleId,
  ]) {
    if (roleId) roleIds.add(roleId);
  }
  roleIds.delete("");
  if (settings().firedRoleId) roleIds.delete(settings().firedRoleId);
  if (settings().blacklistRoleId) roleIds.delete(settings().blacklistRoleId);
  return roleIds;
}

export async function stripServiceRoles(
  target: GuildMember,
  guild: Guild,
  botMember: GuildMember | null,
  reason: string,
  removeFired = false,
): Promise<[string[], string[]]> {
  const removed: string[] = [];
  const errors: string[] = [];
  const roleIds = serviceRoleIds();
  if (removeFired && settings().firedRoleId) roleIds.add(settings().firedRoleId);
  const names = new Set(settings().rolesToCleanupNames);
  for (const role of [...target.roles.cache.values()]) {
    if (role.id === guild.id || isProtectedRole(role)) continue;
    if (!roleIds.has(role.id) && !names.has(role.name)) continue;
    if (!canManageRole(botMember, role)) {
      errors.push(`Роль '${role.name}' выше бота`);
      continue;
    }
    try {
      await target.roles.remove(role, reason.slice(0, 512));
      removed.push(cleanRoleName(role.name));
    } catch (error) {
      errors.push(`${role.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return [removed, errors];
}

export function leaveNickname(end: number, name: string) {
  const until = new Date(end - 1).toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow" }).slice(0, 5);
  return fitNickname("Отпуск до " + until, name);
}

export function dutyNickname(userId: string, name: string, normal: string, persist = true): string {
  const now = Date.now();
  const leave = liveLeaves().find(row => row.author === userId && row.state === "active" && row.end! > now);
  if (!leave) return normal;
  if (!persist) return leaveNickname(leave.end!, name);
  leave.nickname = normal;
  leave.leaveNick = leaveNickname(leave.end!, name);
  storeServiceForm(leave);
  return leave.leaveNick;
}

export async function syncUserRolesAndNickname(
  target: GuildMember,
  guild: Guild,
  rank: string,
  botMember: GuildMember | null,
  options: { overrideDept?: string | null; nicknameOverride?: string | null; reason?: string } = {},
): Promise<[string[], string[], string[]]> {
  const issued: string[] = [];
  const removed: string[] = [];
  const errors: string[] = [];
  const official = canonicalRank(rank);
  if (!official) return [[], [], ["Звание не из списка. Роли не изменены."]];
  const reason = (options.reason ?? "Кадровое действие").slice(0, 512);
  const canAdd = (role: Role | null | undefined): role is Role => {
    if (!role || target.roles.cache.has(role.id)) return false;
    if (roleCanBeGranted(botMember, role)) return true;
    errors.push(isProtectedRole(role) ? `Роль '${role.name}' защищена` : `Роль '${role.name}' выше бота`);
    return false;
  };
  const canRemove = (role: Role | null | undefined): role is Role => {
    if (!role || !target.roles.cache.has(role.id) || isProtectedRole(role)) return false;
    if (canManageRole(botMember, role)) return true;
    errors.push(`Роль '${role.name}' выше бота`);
    return false;
  };

  const base = guild.roles.cache.get(settings().baseRoleId);
  if (canAdd(base)) {
    try {
      await target.roles.add(base, reason);
      issued.push(cleanRoleName(base.name));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  for (const dividerId of [
    settings().dividerPositionId,
    settings().dividerDepartmentId,
    settings().dividerRankId,
    settings().dividerAccessId,
  ]) {
    if (!dividerId) continue;
    const divider = guild.roles.cache.get(dividerId);
    if (!canAdd(divider)) continue;
    try {
      await target.roles.add(divider, reason);
      issued.push(cleanRoleName(divider.name));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  const rankLower = official.toLocaleLowerCase("ru").trim();
  const keepsCadet = rankLower === "рядовой" || rankLower === "ефрейтор";
  const rankRole = findRankRole(guild, official);
  for (const [rankName, roleId] of Object.entries(settings().ranksMap)) {
    if (rankName.toLocaleLowerCase("ru").trim() === rankLower) continue;
    const oldRole = guild.roles.cache.get(roleId);
    if (!canRemove(oldRole)) continue;
    try {
      await target.roles.remove(oldRole, reason);
      removed.push(cleanRoleName(oldRole.name));
    } catch {}
  }
  if (canAdd(rankRole)) {
    try {
      await target.roles.add(rankRole, reason);
      issued.push(cleanRoleName(rankRole.name));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  const currentDept = options.overrideDept ? canonicalDept(options.overrideDept) : memberDepartment(target, guild);
  const stored = getUser(target.id);
  let baseName = options.nicknameOverride
    ?? (stored && stored.nickname && stored.nickname !== "Не указан" ? stored.nickname : target.displayName);
  if (baseName.includes(" | ")) baseName = baseName.slice(baseName.lastIndexOf(" | ") + 3).trim();
  const [newNick, newPosRoleName, newDept] = getNicknameAndRolesForRank(baseName, official, currentDept);

  const newDeptRoleIds = newDept && newDept !== "Нет" ? resolveDepartmentRoleIds(newDept) : [];
  for (const oldRoleId of Object.values(settings().departmentRoleIds)) {
    if (!oldRoleId || newDeptRoleIds.includes(oldRoleId)) continue;
    const oldRole = guild.roles.cache.get(oldRoleId);
    if (!canRemove(oldRole)) continue;
    try {
      await target.roles.remove(oldRole, reason);
      removed.push(cleanRoleName(oldRole.name));
    } catch {}
  }
  for (const newRoleId of newDeptRoleIds) {
    const newRole = guild.roles.cache.get(newRoleId) ?? null;
    if (!canAdd(newRole)) continue;
    try {
      await target.roles.add(newRole, reason);
      issued.push(cleanRoleName(newRole.name));
    } catch {}
  }

  const contractRole = settings().contractRoleId ? guild.roles.cache.get(settings().contractRoleId) ?? null : null;
  const seniorSgtIdx = settings().ranks.indexOf("Старший сержант");
  const targetRankIdx = settings().ranks.indexOf(official);
  if (contractRole && seniorSgtIdx >= 0 && targetRankIdx >= 0) {
    if (targetRankIdx >= seniorSgtIdx) {
      if (canAdd(contractRole)) {
        try {
          await target.roles.add(contractRole, reason);
          issued.push(cleanRoleName(contractRole.name));
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
    } else if (canRemove(contractRole)) {
      try {
        await target.roles.remove(contractRole, reason);
        removed.push(cleanRoleName(contractRole.name));
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  }

  const newPosRoleId = newPosRoleName ? settings().positionRoleIds[newPosRoleName] ?? null : null;
  for (const posId of Object.values(settings().positionRoleIds)) {
    const posRole = guild.roles.cache.get(posId);
    if (!posRole) continue;
    if (posId === newPosRoleId) {
      if (!canAdd(posRole)) continue;
      try {
        await target.roles.add(posRole, reason);
        issued.push(cleanRoleName(posRole.name));
      } catch {}
    } else if (canRemove(posRole)) {
      if (keepsCadet && posRole.id === settings().cadetRoleId) continue;
      try {
        await target.roles.remove(posRole, reason);
        removed.push(cleanRoleName(posRole.name));
      } catch {}
    }
  }

  const cadet = settings().cadetRoleId ? guild.roles.cache.get(settings().cadetRoleId) ?? null : null;
  if (keepsCadet) {
    if (canAdd(cadet)) {
      try {
        await target.roles.add(cadet, reason);
        issued.push(cleanRoleName(cadet.name));
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  } else if (cadet && !newDeptRoleIds.includes(cadet.id) && canRemove(cadet)) {
    try {
      await target.roles.remove(cadet, reason);
      removed.push(cleanRoleName(cadet.name));
    } catch (error) {
      errors.push(`Курсант: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const fired = settings().firedRoleId ? guild.roles.cache.get(settings().firedRoleId) ?? null : null;
  if (canRemove(fired)) {
    try {
      await target.roles.remove(fired, reason);
      removed.push(cleanRoleName(fired.name));
    } catch {}
  }

  const prefix = newNick.includes(" | ") ? newNick.split(" | ", 1)[0] ?? newNick : newNick;
  const finalNick = newNick.includes(" | ") ? fitNickname(prefix, baseName) : newNick.slice(0, 32);
  try {
    await target.setNickname(dutyNickname(target.id, baseName, finalNick), reason);
  } catch (error) {
    errors.push(`Ник: ${error instanceof Error ? error.message : String(error)}`);
  }
  rememberPosition(target.id, newPosRoleName);
  return [issued, removed, errors];
}

export async function resolveTextChannel(guild: Guild, channelId: string): Promise<GuildTextBasedChannel | null> {
  if (!channelId) return null;
  const cached = guild.channels.cache.get(channelId) ?? await guild.channels.fetch(channelId).catch((error: unknown) => {
    logger.error(`Канал ${channelId} недоступен: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  if (!cached || cached.isDMBased() || !cached.isTextBased() || !("send" in cached)) return null;
  return cached;
}

export async function sendComponents(
  channel: GuildTextBasedChannel,
  components: ReturnType<typeof containerOf> | ReturnType<typeof containerOf>[],
  mentions?: MessageMentionOptions,
): Promise<Message> {
  const list = Array.isArray(components) ? components : [components];
  return channel.send({
    components: list,
    flags: V2_FLAG,
    allowedMentions: mentions ?? { parse: [] },
  });
}

export async function sendNotice(channel: GuildTextBasedChannel, content: string, mentions?: MessageMentionOptions): Promise<void> {
  await sendComponents(channel, containerOf(text(content.slice(0, 4000))), mentions);
}

export async function sendDm(user: User, components: ReturnType<typeof containerOf>[]): Promise<boolean> {
  try {
    await user.send({ components, flags: V2_FLAG, allowedMentions: { parse: [] } });
    return true;
  } catch {
    return false;
  }
}

export function userTag(user: User | GuildMember): string {
  const person = "user" in user ? user.user : user;
  return person.discriminator && person.discriminator !== "0" ? person.tag : person.username;
}

export async function reportSecurity(guild: Guild | null, content: string): Promise<void> {
  const where = guild ? ` guild=${guild.id}` : "";
  logger.warn(`БЕЗОПАСНОСТЬ | ${content}${where}`);
}

export function firedNickname(rawName: string): string {
  const base = plainName(rawName);
  const nick = `Уволен | ${base}`;
  if (nick.length <= 32) return nick;
  const available = 32 - "Уволен | ".length;
  return `Уволен | ${base.slice(0, Math.max(available, 0))}`;
}

export function channelMatches(channelId: string | null, parentId: string | null, ...allowed: string[]): boolean {
  const found = new Set<string>();
  if (channelId) found.add(channelId);
  if (parentId) found.add(parentId);
  const allowedIds = allowed.filter(Boolean);
  return allowedIds.some((id) => found.has(id));
}

export function parentIdOf(channel: object | null): string | null {
  if (!channel || !("parentId" in channel)) return null;
  const parent = (channel as { parentId?: string | null }).parentId;
  return parent ?? null;
}

export { discordReason };
