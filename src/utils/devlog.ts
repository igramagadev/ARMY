import type { Client } from "discord.js";
import { settings } from "../config/settings.js";
import { containerOf, text, V2_FLAG } from "./ui.js";

const REPEAT_MS = 90_000;
const QUEUE_LIMIT = 15;

let client: Client | null = null;
const pending: Array<{ name: string; message: string }> = [];
const recent = new Map<string, number>();

export function redact(value: string): string {
  let text = value;
  for (const token of [process.env.DISCORD_BOT_TOKEN, process.env.REPORT_VISION_KEY]) {
    if (token && token.length > 8) text = text.split(token).join("[token]");
  }
  text = text.replace(/(\/(?:webhooks|interactions)\/\d+\/)[\w.-]+/g, "$1[secret]")
    .replace(/(https:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\/attachments\/)[^\s"]+/g, "$1[private]");
  return text.replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}/g, "[token]");
}

export function attachDeveloperClient(next: Client): void {
  client = next;
  const queued = pending.splice(0);
  for (const item of queued) void deliver(item.name, item.message);
}

export function reportDeveloperError(name: string, code: string, eventId: string): void {
  const clean = [code, new Date().toISOString(), eventId].join(" · ");
  const key = `${name}/${code}`;
  const now = Date.now();
  if (now - (recent.get(key) ?? 0) < REPEAT_MS) return;
  recent.set(key, now);
  if (recent.size > 200) {
    const oldest = recent.keys().next().value;
    if (oldest) recent.delete(oldest);
  }
  if (!client?.isReady()) {
    if (pending.length < QUEUE_LIMIT) pending.push({ name, message: clean });
    return;
  }
  void deliver(name, clean);
}

async function deliver(name: string, message: string): Promise<void> {
  const developerId = settings().developerId;
  if (!developerId || !client) return;
  try {
    const user = await client.users.fetch(developerId);
    const parts = [text("# Ошибка"), text(`**${name}**`)];
    if (message.trim()) parts.push(text(message));
    await user.send({
      components: [containerOf(...parts)],
      flags: V2_FLAG,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error(`[devlog] не удалось отправить ошибку разработчику: ${error instanceof Error ? error.message : String(error)}`);
  }
}
