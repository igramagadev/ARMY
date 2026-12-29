import type { Attachment, Message } from "discord.js";
import { settings } from "../config/settings.js";
import {
  countShots,
  listShotHashes,
  storeReport,
  getUser,
} from "../database/db.js";
import { tryLock } from "../utils/guard.js";
import { fingerprint, sameShot } from "../utils/imagehash.js";
import { createLogger, securityEvent } from "../utils/logger.js";
import { blacklistBlockMessage } from "../utils/personnel.js";
import { claimedNumbers, expectedNumbers, EXTRA_REPORTS, kindTitle, numberLabel, type ExtraReportKind } from "../utils/reports.js";
import { iso, mskStartOfWeek } from "../utils/time.js";
import { containerOf, text, V2_FLAG } from "../utils/ui.js";
import { judgeExtraReport, judgeSupplyShot, judgeVvkShot } from "./reportVision.js";

const logger = createLogger("bot.reports");
const MAX_IMAGES = 10;
const MAX_BYTES = 8_000_000;
let checking = 0;

async function tell(message: Message, body: string, accepted: boolean): Promise<void> {
  const heading = accepted ? "# Отчёт засчитан" : "# Отчёт не засчитан";
  const payload: import("discord.js").MessageCreateOptions = {
    components: [containerOf(text(heading), text(body), text("-# Игровые скриншоты проверяются через Google Gemini. Не прикладывайте личные данные."))],
    flags: V2_FLAG,
    allowedMentions: { parse: [] },
  };
  logger.info(`Проверка отчёта message=${message.id} author=${message.author.id} channel=${message.channelId} accepted=${accepted}`);
  securityEvent("report", { actor:message.author.id, message:message.id, channel:message.channelId, accepted });
  const results = await Promise.allSettled([
    message.react(accepted ? "✅" : "❌"),
    message.author.send(payload),
  ]);
  if (results[0].status === "rejected") logger.exception(`Не удалось поставить реакцию на отчёт ${message.id}`, results[0].reason);
  if (results[1].status === "rejected") logger.warn(`ЛС недоступны для ${message.author.id}`);
}

async function download(attachment: Attachment): Promise<{ bytes: Buffer; mime: string } | null> {
  if (!attachment.contentType?.startsWith("image/")) return null;
  if (attachment.size > MAX_BYTES) return null;
  if (!attachment.url.startsWith("https://cdn.discordapp.com/attachments/")) return null;
  const response = await fetch(attachment.url, { redirect:"error", signal: AbortSignal.timeout(20_000) });
  if (!response.ok) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_BYTES) return null;
  return { bytes, mime: attachment.contentType };
}

export async function handleReportMessage(message: Message): Promise<void> {
  if (message.author.bot || !message.guild || message.guild.id !== settings().guildId) return;
  const config = settings();
  const extra = (Object.keys(config.extraReportChannelIds) as ExtraReportKind[])
    .find((kind) => config.extraReportChannelIds[kind] === message.channelId);
  const kind = message.channelId === config.vvkReportChannelId ? "vvk"
    : message.channelId === config.supplyReportChannelId ? "supply" : extra;
  if (!kind) return;

  const images = [...message.attachments.values()].filter((item) => item.contentType?.startsWith("image/"));
  if (images.length === 0) {
    if (message.attachments.size || message.content.trim()) await tell(message, "Приложите скриншоты к сообщению.", false);
    return;
  }
  if (images.length > MAX_IMAGES) {
    await tell(message, `За одно сообщение не больше ${MAX_IMAGES} скринов.`, false);
    return;
  }

  const user = getUser(message.author.id);
  if (!user || user.status !== "active") {
    await tell(message, "Отчёт принимает только действующий военнослужащий.", false);
    return;
  }
  const blocked = blacklistBlockMessage(message.author.id);
  if (blocked) {
    await tell(message, blocked, false);
    return;
  }
  if (!settings().reportVisionKey) {
    await tell(message, "Проверка скринов не настроена. Отчёт не засчитан.", false);
    return;
  }

  const unlock = await tryLock(`report:${message.author.id}:${kind}`, 120_000);
  if (!unlock) {
    await tell(message, "Предыдущий отчёт ещё проверяется. Отправьте этот отчёт позже.", false);
    return;
  }
  if (checking >= 2) {
    unlock();
    await tell(message,"Проверка занята. Повторите отправку через минуту.",false);
    return;
  }
  checking++;
  try {
    if (kind !== "vvk" && kind !== "supply") {
      await handleExtraReport(message, kind, images);
      return;
    }
    const already = countShots(message.author.id, kind, null);
    const expected = expectedNumbers(already, images.length);
    const claimed = claimedNumbers(message.content);
    const numbersOk = claimed?.length === expected.length && claimed.every((value, index) => value === expected[index]);
    if (!numbersOk) {
      const word = kind === "vvk" ? "ВВК или присяги" : "поставки или ограбления";
      await tell(message, `Напиши номер ${word}. Уже зачтено ${already}, для этих скринов нужен **${numberLabel(expected)}**.`, false);
      return;
    }
    const known = listShotHashes();
    const notes: string[] = [];
    const accepted: string[] = [];
    const batch: string[] = [];
    let rejected = 0;
    let index = 0;
    for (const attachment of images) {
      index += 1;
      const file = await download(attachment).catch(() => null);
      if (!file) {
        rejected += 1;
        notes.push(`скрин ${index} — не удалось прочитать`);
        continue;
      }
      const hash = await fingerprint(file.bytes);
      if (batch.some((item) => sameShot(item, hash)) || known.some((item) => sameShot(item, hash))) {
        rejected += 1;
        notes.push(`скрин ${index} — такой же скрин`);
        continue;
      }
      batch.push(hash);
      const verdict = kind === "vvk"
        ? await judgeVvkShot(file.bytes, file.mime)
        : await judgeSupplyShot(file.bytes, file.mime);
      if (verdict.status === "failed") {
        await tell(message, "Проверка скринов не ответила. Отправьте отчёт ещё раз.", false);
        return;
      }
      if (verdict.status === "reject") {
        rejected += 1;
        notes.push(`скрин ${index} — ${verdict.reason}`);
        continue;
      }
      accepted.push(hash);
    }
    const stored = storeReport({
      messageId: message.id,
      userId: message.author.id,
      kind,
      hashes: accepted,
      rejected,
    });
    if (stored.status === "duplicate-message") {
      await tell(message, "Этот отчёт уже посчитан.", false);
      return;
    }
    if (stored.status === "error") {
      await tell(message, "Отчёт не сохранился. Отправьте его ещё раз.", false);
      return;
    }
    const duplicates = stored.duplicates.length;
    const saved = stored.saved.length;
    const total = countShots(message.author.id, kind, null);
    const week = countShots(message.author.id, kind, iso(mskStartOfWeek()));
    const lines = [
      `**${kindTitle(kind)}**  засчитано ${saved}`,
      rejected + duplicates ? `**Отклонено**  ${rejected + duplicates}` : "",
      notes.length ? notes.join("\n") : "",
      `**Номера**  ${numberLabel(expected)}`,
      `**Следующий**  ${total + 1}`,
      `**За неделю**  ${week}`,
      `**Всего**  ${total}`,
    ].filter(Boolean);
    await tell(message, lines.join("\n"), saved > 0);
    logger.info(`ОТЧЁТ | ${kind} | ${message.author.id} | +${saved} / -${rejected + duplicates}`);
  } catch (error) {
    logger.exception("Ошибка проверки отчёта", error);
    await tell(message, "Проверка прервалась. Проверьте личный счёт в /profile.", false);
  } finally {
    checking--;
    unlock();
  }
}

async function handleExtraReport(message: Message, kind: ExtraReportKind, images: Attachment[]): Promise<void> {
  const { min, max, title } = EXTRA_REPORTS[kind];
  if (images.length < min || images.length > max) {
    const quantity = min === max ? String(min) : `от ${min} до ${max}`;
    await tell(message, `**${title}** · приложите ${quantity} скриншотов к одному сообщению.`, false);
    return;
  }

  const shots: Array<NonNullable<Awaited<ReturnType<typeof download>>>> = [];
  const hashes: string[] = [];
  const known = listShotHashes();
  for (const [index, attachment] of images.entries()) {
    const shot = await download(attachment).catch(() => null);
    const hash = shot && await fingerprint(shot.bytes);
    if (!shot || !hash || !hash.startsWith("d:")) {
      await tell(message, `Скрин ${index + 1} не читается. Приложите изображения до 8 МБ.`, false);
      return;
    }
    if (hashes.includes(hash) || known.some((prior) => sameShot(prior, hash))) {
      await tell(message, `Скрин ${index + 1} повторяется или уже был засчитан.`, false);
      return;
    }
    shots.push(shot);
    hashes.push(hash);
  }

  const verdict = await judgeExtraReport(kind, shots);
  if (verdict.status !== "ok") {
    const reason = verdict.status === "failed"
      ? "Проверка скринов не ответила. Отправьте отчёт ещё раз."
      : verdict.reason;
    await tell(message, reason, false);
    return;
  }

  const stored = storeReport({
    messageId: message.id,
    userId: message.author.id,
    kind,
    hashes,
    rejected: 0,
    points: verdict.points,
  });
  if (stored.status !== "saved" || stored.duplicates.length) {
    const reason = stored.status === "error" ? "Отчёт не сохранился. Отправьте его ещё раз."
      : "Этот отчёт или один из скринов уже засчитан.";
    await tell(message, reason, false);
    return;
  }

  const week = countShots(message.author.id, kind, iso(mskStartOfWeek()));
  const total = countShots(message.author.id, kind, null);
  const result = kind === "post" ? `Баллы за пост · ${verdict.points}` : "Засчитан один отчёт";
  await tell(message, `**${title}** · ${result}\n**За неделю**  ${week}\n**Всего**  ${total}`, true);
  logger.info(`ОТЧЁТ | ${kind} | ${message.author.id} | +${verdict.points}`);
}
