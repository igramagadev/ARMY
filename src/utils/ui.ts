import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  FileBuilder,
  FileUploadBuilder,
  LabelBuilder,
  MediaGalleryBuilder,
  MessageFlags,
  ModalBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SectionBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  ThumbnailBuilder,
  UserSelectMenuBuilder,
  type FileUploadType,
  type MessageActionRowComponentBuilder,
} from "discord.js";
import { ACCENT } from "../config/settings.js";

export const V2_FLAG = MessageFlags.IsComponentsV2;
export const EPHEMERAL_V2 = MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral;

export type ContainerPart = TextDisplayBuilder | SeparatorBuilder | SectionBuilder | ActionRowBuilder<MessageActionRowComponentBuilder> | FileBuilder | MediaGalleryBuilder;

function withoutEmoji(value: string): string {
  return value.replace(/<a?:\w+:\d+>|[#*0-9]\uFE0F?\u20E3|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\uFE0F]/gu, "");
}

export function text(content: string): TextDisplayBuilder {
  const formatted = withoutEmoji(content).replace(/^# ([^\n]+)/u, "## $1");
  const value = formatted.slice(0, 4000);
  return new TextDisplayBuilder().setContent(value || "—");
}

export function line(spacing: "small" | "large" = "small"): SeparatorBuilder {
  return new SeparatorBuilder()
    .setDivider(true)
    .setSpacing(spacing === "large" ? SeparatorSpacingSize.Large : SeparatorSpacingSize.Small);
}

export function air(): SeparatorBuilder {
  return new SeparatorBuilder().setDivider(false).setSpacing(SeparatorSpacingSize.Small);
}

export function dossier(rows: Array<[string, string]>): string {
  return rows
    .filter(([, value]) => value.trim())
    .map(([label, value]) => `**${label}**  ${value}`)
    .join("\n");
}

export function containerOf(...parts: ContainerPart[]): ContainerBuilder {
  const container = new ContainerBuilder().setAccentColor(ACCENT);
  const first = parts[0];
  if (first instanceof TextDisplayBuilder && first.data.content?.startsWith("## ")) {
    const title = first.data.content;
    const section = /склад|постав/i.test(title) ? "СНАБЖЕНИЕ"
      : /отчёт|сводка|присяга/i.test(title) ? "ОТЧЁТНОСТЬ"
      : /отпуск|отгул/i.test(title) ? "ОТСУТСТВИЯ"
      : /допуск|реестр/i.test(title) ? "ПРОПУСКНОЙ РЕЖИМ"
      : /заяв|аудит|рапорт|кадр|перевод|контракт/i.test(title) ? "КАДРОВАЯ СЛУЖБА"
      : "ЭЛЕКТРОННАЯ ПРИЁМНАЯ";
    container.addTextDisplayComponents(text("-# ВС РФ   /   " + section));
  }
  for (const part of parts) {
    if (part instanceof TextDisplayBuilder) container.addTextDisplayComponents(part);
    else if (part instanceof SeparatorBuilder) container.addSeparatorComponents(part);
    else if (part instanceof SectionBuilder) container.addSectionComponents(part);
    else if (part instanceof FileBuilder) container.addFileComponents(part);
    else if (part instanceof MediaGalleryBuilder) container.addMediaGalleryComponents(part);
    else container.addActionRowComponents(part);
  }
  return container;
}

export function v2(content: string): ContainerBuilder {
  return containerOf(text(content.trim()));
}

export function screen(copy: string, ...controls: MessageActionRowComponentBuilder[]): ContainerBuilder {
  const trimmed = copy.trim();
  const breakAt = trimmed.indexOf("\n");
  const head = (breakAt === -1 ? trimmed : trimmed.slice(0, breakAt)).trim();
  const rest = breakAt === -1 ? "" : trimmed.slice(breakAt + 1).trim();
  const parts: ContainerPart[] = [text(head || "—")];
  if (rest) parts.push(text(rest));
  if (controls.length) parts.push(line(), actionRow(...controls));
  return containerOf(...parts);
}

export function spread(rows: Array<[string, string]>): TextDisplayBuilder[] {
  const body = rows
    .filter(([, value]) => value.trim())
    .map(([label, value]) => `**${label}** · ${value.trim()}`)
    .join("\n");
  return body ? [text(body)] : [];
}

export function brief(title: string, lead: string, rows: Array<[string, string]>): ContainerBuilder {
  const parts: ContainerPart[] = [text(`# ${title}`), text(lead)];
  const facts = spread(rows);
  if (facts.length) parts.push(line(), ...facts);
  return containerOf(...parts);
}

export function button(customId: string, label: string, style: ButtonStyle): ButtonBuilder {
  return new ButtonBuilder().setCustomId(customId).setLabel(withoutEmoji(label)).setStyle(style);
}

export function spotlight(rows: Array<[string, string]>): TextDisplayBuilder {
  const body = rows
    .filter(([, value]) => value.trim())
    .map(([label, value]) => `**${label}** · ${value.trim()}`)
    .join("\n");
  return text(body || "—");
}

export function profileSection(copy: string, avatarUrl: string): SectionBuilder {
  return new SectionBuilder()
    .addTextDisplayComponents(text(copy))
    .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatarUrl).setDescription("Профиль"));
}

export function actionRow(...components: MessageActionRowComponentBuilder[]): ActionRowBuilder<MessageActionRowComponentBuilder> {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...components);
}

export function userSelect(customId: string, placeholder: string): UserSelectMenuBuilder {
  return new UserSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder);
}

export function stringSelect(
  customId: string,
  placeholder: string,
  options: Array<{ label: string; value: string; description?: string }>,
): StringSelectMenuBuilder {
  return new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder(placeholder)
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(options.slice(0, 25).map((option) => ({
      label: option.label.slice(0, 100),
      value: option.value.slice(0, 100),
      description: option.description?.slice(0, 100),
    })));
}

export interface ModalField {
  customId: string;
  label: string;
  description?: string;
  style?: TextInputStyle;
  required?: boolean;
  maxLength?: number;
  placeholder?: string;
  value?: string;
  choices?: string[];
  upload?: boolean;
  fileTypes?: FileUploadType[];
}

function choiceMenu(field: ModalField): StringSelectMenuBuilder {
  const current = (field.value ?? "").trim();
  return new StringSelectMenuBuilder()
    .setCustomId(field.customId)
    .setPlaceholder((field.placeholder ?? "Выберите").slice(0, 150))
    .setMinValues(1)
    .setMaxValues(1)
    .setRequired(field.required ?? true)
    .addOptions((field.choices ?? []).slice(0, 25).map((choice) => ({
      label: choice.slice(0, 100),
      value: choice.slice(0, 100),
      default: choice === current,
    })));
}

export function modalOf(customId: string, title: string, fields: ModalField[]): ModalBuilder {
  const modal = new ModalBuilder().setCustomId(customId).setTitle(title.slice(0, 45));
  for (const field of fields) {
    const label = new LabelBuilder().setLabel(field.label.slice(0, 45));
    if (field.description) label.setDescription(field.description.slice(0, 100));
    if (field.upload) {
      const upload = new FileUploadBuilder()
        .setCustomId(field.customId)
        .setRequired(field.required ?? true)
        .setMaxValues(1);
      if (field.required !== false) upload.setMinValues(1);
      if (field.fileTypes?.length) upload.setFileTypes(...field.fileTypes);
      label.setFileUploadComponent(upload);
    } else if (field.choices?.length) {
      label.setStringSelectMenuComponent(choiceMenu(field));
    } else {
      const input = new TextInputBuilder()
        .setCustomId(field.customId)
        .setStyle(field.style ?? TextInputStyle.Short)
        .setRequired(field.required ?? true);
      if (field.maxLength) input.setMaxLength(field.maxLength);
      if (field.placeholder) input.setPlaceholder(field.placeholder.slice(0, 100));
      const value = (field.value ?? "").slice(0, field.maxLength ?? 4000);
      if (value) input.setValue(value);
      label.setTextInputComponent(input);
    }
    modal.addLabelComponents(label);
  }
  return modal;
}

export function componentTexts(components: readonly unknown[]): string[] {
  const texts: string[] = [];
  const walk = (items: readonly unknown[]): void => {
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const record = item as { content?: unknown; components?: unknown; accessory?: unknown };
      if (typeof record.content === "string") texts.push(record.content);
      if (Array.isArray(record.components)) walk(record.components);
      if (record.accessory) walk([record.accessory]);
    }
  };
  walk(components);
  return texts;
}

export function componentTreeHasId(components: readonly unknown[], target: string): boolean {
  const walk = (items: readonly unknown[]): boolean => {
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const record = item as {
        customId?: unknown;
        custom_id?: unknown;
        components?: unknown;
        accessory?: unknown;
        toJSON?: () => unknown;
      };
      if (record.customId === target || record.custom_id === target) return true;
      if (Array.isArray(record.components) && walk(record.components)) return true;
      if (record.accessory && walk([record.accessory])) return true;
      if (typeof record.toJSON === "function") {
        try {
          const raw = record.toJSON();
          if (raw !== item && walk([raw])) return true;
        } catch {}
      }
    }
    return false;
  };
  return walk(components);
}
