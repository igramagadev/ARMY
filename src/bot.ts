import { handleServiceInteraction, serviceKinds, syncLeaves } from "./features/services.js";
import { handleSupplyRequestInteraction } from "./features/supplyRequests.js";
import { handleDepartmentInteraction } from "./features/departments.js";
import { Client, Events, AuditLogEvent, GatewayIntentBits, Partials } from "discord.js";
import { settings } from "./config/settings.js";
import { checkpointDb, listExpiredBlacklist, reopenStuckClaims } from "./database/db.js";
import { getUser } from "./database/db.js";
import { handleApplicationInteraction } from "./features/applications.js";
import { handlePassInteraction } from "./features/passes.js";
import { handleAuditInteraction } from "./features/audit.js";
import { handleProfileCommand, handleProfileInteraction, registerProfileCommand } from "./features/profile.js";
import { handleSummaryCommand, postWeeklySummary, registerSummaryCommand } from "./features/reportSummary.js";
import { handleReportMessage } from "./features/reports.js";
import { handleQuestionCommand, handleQuestionInteraction, registerQuestionCommand, relayQuestionMessage } from "./features/questions.js";
import { handleStaffInteraction } from "./features/staff.js";
import type { AppInteraction } from "./features/interact.js";
import { takeBlacklist } from "./features/blacklist.js";
import { alertOps, createLogger, logAccess, securityEvent } from "./utils/logger.js";
import { sendV2Panel } from "./utils/panels.js";
import { reportSecurity, userTag } from "./utils/roles.js";
import { updateBlacklistRoster, updateCppsRoster } from "./utils/roster.js";
import { attachDeveloperClient } from "./utils/devlog.js";
import { EPHEMERAL_V2, v2 } from "./utils/ui.js";

const logger = createLogger("bot");
const timers: NodeJS.Timeout[] = [];
let panelsReady = false;
let missingKey = "";

export function createBot(): Client {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildModeration,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel],
    allowedMentions: { parse: [] },
  });

  client.once(Events.ClientReady, async (ready) => {
    attachDeveloperClient(ready);
    securityEvent("startup", { bot:ready.user.id, guild:settings().guildId });
    logger.info(`${ready.user.tag} запущен (ID: ${ready.user.id}), серверов: ${ready.guilds.cache.size}`);
    for (const warning of settings().validate()) logger.warn(`Конфиг: ${warning}`);
    for (const guild of [...ready.guilds.cache.values()]) {
      if (guild.id === settings().guildId) continue;
      logAccess("foreign_guild", "0", false, "0", guild.id);
      await guild.leave().catch((error: unknown) => logger.exception(`Не удалось выйти с сервера ${guild.id}`, error));
    }
    if (panelsReady) return;
    panelsReady = true;
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const home = ready.guilds.cache.get(settings().guildId);
    if (home) await home.members.fetch().catch(() => null);
    await sendV2Panel(ready, settings().applicationPanelChannelId, "application");
    await sendV2Panel(ready, settings().resignationPanelChannelId, "resignation");
    await sendV2Panel(ready, settings().auditPanelChannelId, "audit");
    await sendV2Panel(ready, settings().staffRequestsPanelChannelId, "staff_request");
    const services = settings().services;
    if (services.pass) await sendV2Panel(ready, services.pass, "pass");
    if (home) {
      const tick = () => syncLeaves(home).catch(error => logger.exception("Проверка отпусков", error));
      await tick();
      timers.push(setInterval(() => void tick(), 60000));
    }
    for (const kind of serviceKinds) {
      if (services[kind]) await sendV2Panel(ready, services[kind], "service:" + kind);
    }
    if (settings().supplyRequestPanelId) {
      await sendV2Panel(ready, settings().supplyRequestPanelId, "supply_request");
    }
    if (settings().departmentApplicationPanelId) {
      await sendV2Panel(ready, settings().departmentApplicationPanelId, "department_application");
    }
    if (settings().departmentTransferPanelId) {
      await sendV2Panel(ready, settings().departmentTransferPanelId, "department_transfer");
    }
    if (home) {
      await registerQuestionCommand(home).catch((error: unknown) => logger.exception("Не удалось зарегистрировать /вопрос", error));
      await registerProfileCommand(home).catch((error: unknown) => logger.exception("Не удалось зарегистрировать /profile", error));
      await registerSummaryCommand(home).catch((error: unknown) => logger.exception("Не удалось зарегистрировать /сводка", error));
      await postWeeklySummary(ready).catch((error: unknown) => logger.exception("Не удалось отправить итог недели", error));
    }
    if (home) {
      await updateCppsRoster(home).catch((error: unknown) => logger.exception(`Ошибка обновления состава: ${String(error)}`, error));
      await updateBlacklistRoster(home).catch((error: unknown) => logger.exception(`Ошибка обновления состава: ${String(error)}`, error));
    }
    timers.push(setInterval(() => void reopenTask(), 5 * 60 * 1000));
    timers.push(setInterval(() => void expireTask(ready), 2 * 60 * 1000));
    timers.push(setInterval(() => void syncTask(ready), 10 * 60 * 1000));
    timers.push(setInterval(() => void rosterTask(ready), 30 * 60 * 1000));
    timers.push(setInterval(() => void postWeeklySummary(ready).catch((error: unknown) => logger.exception("Не удалось отправить итог недели", error)), 10 * 60 * 1000));
  });

  client.on(Events.GuildCreate, async (guild) => {
    if (guild.id === settings().guildId) return;
    logAccess("foreign_guild_join", "0", false, "0", guild.id);
    await guild.leave().catch((error: unknown) => logger.exception(`Не удалось выйти с сервера ${guild.id}`, error));
  });

  client.on(Events.MessageCreate, (message) => {
    void handleReportMessage(message).catch((error: unknown) => logger.exception("Ошибка отчёта", error));
    void relayQuestionMessage(message).catch((error: unknown) => logger.exception("Ошибка пересылки вопроса", error));
  });

  client.on(Events.GuildMemberUpdate, (before, after) => {
    if (after.guild.id !== settings().guildId) return;
    const added = after.roles.cache.filter(r => !before.roles.cache.has(r.id));
    const removed = before.roles.cache.filter(r => !after.roles.cache.has(r.id));
    if (added.size || removed.size || before.nickname !== after.nickname) {
      securityEvent("member_update", { target:after.id, added:[...added.keys()].join(","),
        removed:[...removed.keys()].join(","), nicknameChanged: before.nickname !== after.nickname });
    }
  });
  client.on(Events.GuildAuditLogEntryCreate, (entry,guild) => {
    if(guild.id!==settings().guildId) return;
    if([AuditLogEvent.MemberRoleUpdate,AuditLogEvent.MemberUpdate,AuditLogEvent.RoleUpdate,
        AuditLogEvent.RoleCreate,AuditLogEvent.RoleDelete,AuditLogEvent.ChannelOverwriteCreate,
        AuditLogEvent.ChannelOverwriteUpdate,AuditLogEvent.ChannelOverwriteDelete].includes(entry.action)){
      securityEvent("discord_audit",{actor:entry.executorId??"unknown",target:entry.targetId,record:entry.id,action:entry.action});
      if(entry.changes.some(change=>["allow","deny","permissions"].includes(change.key))) alertOps("permissions_changed");
    }
  });
  client.on(Events.GuildRoleUpdate, (before, after) => {
    if (after.guild.id === settings().guildId && before.permissions.bitfield !== after.permissions.bitfield) {
      alertOps("permissions_changed");
      securityEvent("permissions", { role:after.id, before:String(before.permissions.bitfield), after:String(after.permissions.bitfield) });
    }
  });
  client.on(Events.InteractionCreate, async (interaction) => {
    const action = interaction.isChatInputCommand() ? interaction.commandName :
      "customId" in interaction ? interaction.customId : String(interaction.type);
    const context = { actor: interaction.user.id, guild: interaction.guildId, channel:interaction.channelId,
      message: "message" in interaction ? interaction.message?.id : undefined, interaction: interaction.id, action };
    securityEvent("interaction",context);
    let failed = false;
    try {
      if (interaction.isChatInputCommand()) {
        if (interaction.guildId && interaction.guildId !== settings().guildId) {
          logAccess("foreign_guild", interaction.user.id, false, "0", interaction.guildId);
          if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({ components: [v2("Бот обслуживает только один сервер.")], flags: EPHEMERAL_V2 });
          }
          return;
        }
        if (interaction.commandName === "profile") await handleProfileCommand(interaction);
        else if (interaction.commandName === "сводка") await handleSummaryCommand(interaction);
        else await handleQuestionCommand(interaction);
        return;
      }
      if (!interaction.isButton() && !interaction.isStringSelectMenu() && !interaction.isUserSelectMenu() && !interaction.isModalSubmit()) {
        return;
      }
      if (!interaction.guildId && interaction.isButton() && interaction.customId.startsWith("question:author_close:")) {
        await handleQuestionInteraction(interaction as AppInteraction);
        return;
      }
      if (interaction.guildId !== settings().guildId) {
        logAccess("foreign_guild", interaction.user.id, false, "0", interaction.guildId ?? "0");
        const payload = { components: [v2("Бот обслуживает только один сервер.")], flags: EPHEMERAL_V2 };
        if (!interaction.replied && !interaction.deferred) await interaction.reply(payload);
        return;
      }
      const current = interaction as AppInteraction;
      if (await handleProfileInteraction(current)) return;
      if (await handleQuestionInteraction(current)) return;
      if (await handleServiceInteraction(current)) return;
      if (await handleSupplyRequestInteraction(current)) return;
      if (await handleDepartmentInteraction(current)) return;
      if (await handlePassInteraction(current)) return;
      if (await handleApplicationInteraction(current)) return;
      if (await handleStaffInteraction(current)) return;
      await handleAuditInteraction(current);
    } catch (error) {
      failed = true;
      logger.exception(`Ошибка в событии interactionCreate`, error);
      if (!interaction.isRepliable()) return;
      const payload = { components: [v2("Не удалось выполнить действие. Сообщите администратору.")], flags: EPHEMERAL_V2 };
      try {
        if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
        else await interaction.reply(payload);
      } catch (replyError) {
        logger.exception("Не удалось сообщить об ошибке", replyError);
      }
    } finally {
      securityEvent("interaction_end", {...context, failed, acknowledged:interaction.isRepliable() && (interaction.replied || interaction.deferred)});
    }
  });

  client.on(Events.Error, (error) => logger.exception("Ошибка клиента", error));
  return client;
}

async function reopenTask(): Promise<void> {
  const [applications, requests, passes] = reopenStuckClaims(15);
  if (applications || requests || passes) logger.warn(`Возвращены зависшие заявки: ${applications}, рапорты: ${requests}, допуска: ${passes}`);
}

async function expireTask(client: Client<true>): Promise<void> {
  const guild = client.guilds.cache.get(settings().guildId);
  if (!guild) return;
  for (const row of listExpiredBlacklist()) {
    const errors = await takeBlacklist(guild, row.userId, "Срок ЧС истёк", null);
    if (errors.length) logger.error(`Снятие ЧС ${row.userId}: ${errors.join(", ")}`);
  }
}

async function syncTask(client: Client<true>): Promise<void> {
  const guild = client.guilds.cache.get(settings().guildId);
  if (!guild || !settings().baseRoleId) return;
  await guild.members.fetch().catch(() => null);
  const base = guild.roles.cache.get(settings().baseRoleId);
  if (!base) return;
  const missing = [...base.members.values()].filter((member) => !member.user.bot && !getUser(member.id));
  const key = missing.map((member) => member.id).sort().join(",");
  if (key === missingKey) return;
  missingKey = key;
  if (missing.length === 0) return;
  const preview = missing.slice(0, 15).map((member) => `${userTag(member)} (${member.id})`).join(", ");
  const extra = missing.length > 15 ? ` и ещё ${missing.length - 15}` : "";
  await reportSecurity(guild, `Базовая роль без кадровой записи (${missing.length}): ${preview}${extra}`);
}

async function rosterTask(client: Client<true>): Promise<void> {
  const guild = client.guilds.cache.get(settings().guildId);
  if (!guild) return;
  try {
    await updateCppsRoster(guild);
    await updateBlacklistRoster(guild);
  } catch (error) {
    logger.exception(`Ошибка обновления состава: ${error instanceof Error ? error.message : String(error)}`, error);
  }
}

export async function shutdown(client: Client): Promise<void> {
  for (const timer of timers) clearInterval(timer);
  timers.length = 0;
  checkpointDb();
  if (client.isReady()) await client.destroy();
}
