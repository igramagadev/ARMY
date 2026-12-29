import {
  ButtonInteraction,
  GuildMember,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  UserSelectMenuInteraction,
  type ContainerBuilder,
  type ModalBuilder,
} from "discord.js";
import { channelMatches, parentIdOf } from "../utils/roles.js";
import { EPHEMERAL_V2, V2_FLAG, v2 } from "../utils/ui.js";

export type AppInteraction = ButtonInteraction | StringSelectMenuInteraction | UserSelectMenuInteraction | ModalSubmitInteraction;

export async function actorOf(interaction: AppInteraction): Promise<GuildMember | null> {
  if (!interaction.guild) return null;
  if (interaction.inCachedGuild()) return interaction.member;
  return interaction.guild.members.fetch(interaction.user.id).catch(() => null);
}

export function inChannel(interaction: AppInteraction, ...allowed: string[]): boolean {
  return channelMatches(interaction.channelId, parentIdOf(interaction.channel), ...allowed);
}

export async function replyV2(interaction: AppInteraction, container: ContainerBuilder): Promise<void> {
  const payload = { components: [container], flags: EPHEMERAL_V2 };
  if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
  else await interaction.reply(payload);
}

export async function replyText(interaction: AppInteraction, content: string): Promise<void> {
  await replyV2(interaction, v2(content));
}

export async function deferV2(interaction: AppInteraction): Promise<void> {
  if (interaction.deferred || interaction.replied) return;
  await interaction.deferReply({ flags: EPHEMERAL_V2 });
}

export async function editV2(interaction: AppInteraction, container: ContainerBuilder): Promise<void> {
  if (!interaction.deferred && !interaction.replied) await deferV2(interaction);
  await interaction.editReply({ components: [container], flags: V2_FLAG });
}

export async function showModal(interaction: AppInteraction, modal: ModalBuilder): Promise<void> {
  if (!interaction.isModalSubmit()) await interaction.showModal(modal);
}

export function modalValue(interaction: ModalSubmitInteraction, customId: string): string {
  try {
    const selected = interaction.fields.getStringSelectValues(customId);
    if (selected.length) return selected[0] ?? "";
  } catch {}
  try {
    return interaction.fields.getTextInputValue(customId);
  } catch {
    return "";
  }
}

export async function targetMember(interaction: UserSelectMenuInteraction): Promise<GuildMember | null> {
  const id = interaction.values[0];
  if (!id || !interaction.guild) return null;
  return interaction.guild.members.fetch(id).catch(() => null);
}
