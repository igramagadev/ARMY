import { serviceKinds, servicePanel } from "../features/services.js";
import { ButtonStyle, type Client } from "discord.js";
import { settings } from "../config/settings.js";
import { createLogger } from "./logger.js";
import { resolveTextChannel, sendComponents } from "./roles.js";
import { actionRow, button, componentTreeHasId, containerOf, line, text } from "./ui.js";

const logger = createLogger("bot.panels");

const PANEL_IDS: Record<string, string> = {
  application: "panel:application:submit",
  resignation: "panel:resignation:submit",
  audit: "panel:audit:open",
  staff_request: "panel:staff_request:submit",
  pass: "panel:pass:submit",
  supply_request: "supply_request:open",
  department_application: "department:apply",
  department_transfer: "department:transfer",
};

function panelContainer(panelKey: string) {
  if (panelKey === "application") {
    return containerOf(
      text("# Электронная приемная ВС РФ"),
      text("Выберите основание для получения роли."),
      line("large"),
      text("### Для сотрудников"),
      text("• Игровой никнейм\n• Static ID\n• Звание"),
      line(),
      text("### Для других организаций"),
      text("• Игровой никнейм\n• Static ID\n• Кто вы / Откуда\n• Доказательства"),
      line("large"),
      actionRow(
        button("panel:application:submit", "Я сотрудник", ButtonStyle.Primary),
        button("panel:application:other_org", "Другая организация", ButtonStyle.Secondary),
      ),
    );
  }
  if (panelKey === "resignation") {
    return containerOf(
      text("# Расторжение контракта"),
      text("Форма расторжения контракта по собственному желанию."),
      line("large"),
      text("### Требуемые данные"),
      text("• Игровой никнейм\n• Static ID\n• Текущее звание\n• Причина увольнения"),
      line("large"),
      actionRow(button("panel:resignation:submit", "Подать заявление на увольнение", ButtonStyle.Danger)),
    );
  }
  if (panelKey === "audit") {
    return containerOf(
      text("# Кадровый аудит"),
      text("Приём и увольнение · Изменение звания · Перевод · Чёрный список"),
      line(),
      actionRow(button(PANEL_IDS.audit, "Выбрать действие", ButtonStyle.Primary)),
    );
  }
  if (panelKey === "pass") {
    return containerOf(
      text("# Запрос допуска"),
      text("Заполните форму на въезд на территорию ВС РФ. Заявку получит командование."),
      line("large"),
      text("### Требуемые данные"),
      text([
        "• Имя Фамилия | Номер паспорта",
        "• Ксерокопия удостоверения",
        "• Цель прибытия",
        "• Временной промежуток",
      ].join("\n")),
      line(),
      text("Если личность скрыта законом о государственной тайне, укажите жетон вместо паспорта и приложите его фото."),
      line(),
      text("Бот автоматически отметит начальника и заместителей."),
      line("large"),
      actionRow(button("panel:pass:submit", "Запросить допуск", ButtonStyle.Primary)),
    );
  }
  if (panelKey === "supply_request") {
    return containerOf(
      text("# Запрос поставки"),
      text("Укажите место, вид поставки, дату и время по Москве и приоритет. Бот сам отметит роль «Поставщик ВС РФ»."),
      line(),
      actionRow(button(PANEL_IDS.supply_request, "Запросить поставку", ButtonStyle.Primary)),
    );
  }
  if (panelKey === "department_application") {
    return containerOf(
      text("# Заявление в подразделение"),
      text("Для военнослужащих из ВБП. Выберите подразделение, укажите игровое ФИО и номер удостоверения, приложите его скрин и заполните OOC-блок."),
      line(),
      actionRow(button(PANEL_IDS.department_application, "Подать заявление", ButtonStyle.Primary)),
    );
  }
  if (panelKey === "department_transfer") {
    return containerOf(
      text("# Перевод между подразделениями"),
      text("Укажите игровое имя, фамилию и номер удостоверения, затем выберите новый отдел. Бот подставит звание и текущий отдел и отметит руководство выбранного подразделения."),
      line(),
      actionRow(button(PANEL_IDS.department_transfer, "Запросить перевод", ButtonStyle.Primary)),
    );
  }
  if (panelKey === "staff_request") {
    return containerOf(
      text("# Рапорт на сотрудника"),
      text("Повышение · Понижение · Увольнение"),
      text("-# Доступно со звания Старшина"),
      line(),
      actionRow(button(PANEL_IDS.staff_request, "Подать рапорт", ButtonStyle.Primary)),
    );
  }
  return null;
}

export async function sendV2Panel(client: Client<true>, channelId: string, panelKey: string, historyLimit = 50): Promise<boolean> {
  const kind = serviceKinds.find(k => "service:" + k === panelKey);
  const targetId = kind ? "service:" + kind : PANEL_IDS[panelKey];
  const container = kind ? servicePanel(kind) : panelContainer(panelKey);
  if (!targetId || !container) {
    logger.error(`Неизвестный ключ панели: ${panelKey}`);
    return false;
  }
  const guild = client.guilds.cache.get(settings().guildId);
  if (!guild) {
    logger.error(`[${panelKey}] Сервер ${settings().guildId} не найден`);
    return false;
  }
  const channel = await resolveTextChannel(guild, channelId);
  if (!channel) {
    logger.warn(`[${panelKey}] Канал ${channelId} не найден на сервере ${guild.name}`);
    return false;
  }
  try {
    const pins = kind ? (await channel.messages.fetchPins({cache:false})).items.map(item => item.message) : null;
    const matches = (message: import("discord.js").Message) =>
      message.author.id === client.user.id && componentTreeHasId(message.components, targetId);
    const existing = pins?.find(matches) ?? (await channel.messages.fetch({limit: historyLimit})).find(matches);
    const message = existing
      ? await existing.edit({components:[container],allowedMentions:{parse:[]}})
      : await sendComponents(channel, container);
    if (kind && !message.pinned) await message.pin("Постоянная форма");
    logger.info(`[${panelKey}] Панель готова в #${channel.name}`);
    return true;
  } catch (error) {
    logger.error(`[${panelKey}] Ошибка создания панели: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
