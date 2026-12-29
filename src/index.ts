import { singleInstance, monitor } from "./utils/runtime.js";
import { loadSettings } from "./config/settings.js";
import { createBot, shutdown } from "./bot.js";
import { initDb, reopenStuckClaims } from "./database/db.js";
import { createLogger } from "./utils/logger.js";

const logger = createLogger("bot");

async function main(): Promise<void> {
  process.umask(0o077);
  logger.info("Инициализация бота...");
  const config = loadSettings();
  const startupErrors = config.startupErrors();
  if (startupErrors.length) {
    for (const item of startupErrors) logger.error(`Конфиг: ${item}`);
    process.exitCode = 1;
    return;
  }
  singleInstance();
  initDb();
  const [applications, requests, passes] = reopenStuckClaims(null);
  if (applications || requests || passes) {
    logger.warn(`При запуске возвращены зависшие заявки: ${applications}, рапорты: ${requests}, допуска: ${passes}`);
  }
  const bot = createBot();
  const stopMonitor = monitor(bot);
  const stop = async () => {
    stopMonitor();
    setTimeout(()=>process.exit(1),15000).unref();
    await shutdown(bot);
    process.exit(0);
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  logger.info("Запуск бота и подключение к Discord API...");
  process.once("uncaughtException", (error) => {
    try { logger.exception("Фатальная ошибка", error); } finally { process.exit(1); }
  });
  await bot.login(config.discordToken);
}

main().catch((error: unknown) => {
  logger.exception("Бот остановился", error);
  process.exit(1);
});
