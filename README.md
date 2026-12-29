# Discord Bot — Система Управления Фракцией ВС РФ

Комплексный Discord-бот для автоматизации внутренних процессов во фракции **ВС РФ**. Бот принимает заявки на службу, обрабатывает заявления на увольнение, ведёт кадровый аудит, рапорты командиров, чёрный список, вопросы командованию и автоматическую проверку фото-отчётов (ВВК и присяга, поставки) через Gemini Vision.

## Основной функционал

1. **Система заявок на службу**
   - Панель «Электронная приемная ВС РФ» с формами для сотрудников и перевода из других организаций
   - Одобрение/отклонение с причиной, выдача базовой роли, звания и отдела

2. **Система заявлений на увольнение**
   - Панель «Расторжение контракта»
   - Снятие фракционных ролей при одобрении и выдача роли «Уволен»

3. **Кадровый аудит**
   - Панель старшего состава: принятие, повышение, понижение, перевод, увольнение, чёрный список
   - Дерево подчинённости и кулдауны повышений
   - Журнал кадровых действий в аудит-канал

4. **Рапорты командиров**
   - Панель «Списки повышения» для подачи рапортов на повышение, понижение, увольнение и ЧС
   - Дневной лимит и проверка подчинённости

5. **Фото-отчёты и статистика (`/profile`, `/сводка`)**
   - **ВВК и присяга** (`REPORT_VVK_CHANNEL_ID`): общий канал для скриншотов ВВК или присяги (от 1 до 10 скринов в сообщении)
   - **Поставки** (`REPORT_SUPPLY_CHANNEL_ID`): скриншоты поставок (строка рации о начале поставки или плашка загрузки ящиков)
   - Проверка на дубликаты скринов, автоматическая проверка через Gemini Vision и еженедельный итог в воскресенье вечером

6. **Вопросы командованию (`/вопрос`)**
   - Тикет-система с созданием ветки и перепиской с автором через ЛС

7. **Допуска на территорию**
   - Панель в канале запросов: имя и паспорт (или жетон), ксерокопия, цель и срок
   - Заявку отмечают Начальник и заместители; одобренный допуск публикуется отдельным сообщением

## Требования

- Node.js 22.13 или новее
- Зависимости: `discord.js`, `dotenv`, `sharp`
- Docker (рекомендуется для сервера)

## Установка и запуск

### Подготовка

1. Создайте `.env` по образцу [`.env.example`](.env.example).
2. Заполните токен, `GUILD_ID`, каналы, роли, `RANKS`, `RANKS_MAP`, `DEPARTMENT_ROLE_IDS`, `POSITION_ROLE_IDS`.

### Способ 1: Node.js

```bash
npm ci
npm run build
npm start
```

Для разработки: `npm run dev`. Для тестов: `npm test`.

### Способ 2: Docker

```bash
docker compose up -d --build
```

Логи:

```bash
docker logs -f armylyb_bot
```

Остановка:

```bash
docker compose stop
```

Если контейнер не может писать в `data/`, на хосте выполните `chown -R 1000:1000 data`.

## Справочник конфигурации (`.env`)

Шаблон переменных находится в [`.env.example`](.env.example). Краткая сводка:

- **Обязательные для старта:** `DISCORD_BOT_TOKEN`, `GUILD_ID`, `AUDIT_PANEL_CHANNEL_ID`, `AUDIT_LOG_CHANNEL_ID`, `BASE_ROLE_ID`, `SS_ROLE_ID` (или `LEADER_ID`), `RANKS`, `RANKS_MAP`.
- **Каналы панелей и логов:** `APPLICATION_PANEL_CHANNEL_ID`, `APPLICATION_REVIEW_CHANNEL_ID`, `RESIGNATION_PANEL_CHANNEL_ID`, `RESIGNATION_REVIEW_CHANNEL_ID`, `STAFF_REQUESTS_PANEL_CHANNEL_ID`, `STAFF_REQUESTS_CHANNEL_ID`, `BLACKLIST_CHANNEL_ID`, `BLACKLIST_ROSTER_CHANNEL_ID`.
- **Отчёты и вопросы:** `REPORT_VVK_CHANNEL_ID`, `REPORT_SUPPLY_CHANNEL_ID`, `REPORT_VISION_KEY`, `REPORT_VISION_MODEL`, `QUESTION_CHANNEL_ID`.
- **Допуска:** `PASS_REQUEST_CHANNEL_ID`, `PASS_APPROVED_CHANNEL_ID`, `PASS_DAILY_LIMIT`. Отметку получают роли `COMMAND_CHIEF_ROLE_ID` и `COMMAND_DEPUTY_ROLE_ID`.
- **Роли и структура:** `CADET_ROLE_ID`, `FIRED_ROLE_ID`, `BLACKLIST_ROLE_ID`, `RECERTIFICATION_ROLE_ID`, `LEADER_ID`, `COMMAND_CHIEF_ROLE_ID`, `COMMAND_DEPUTY_ROLE_ID`, `DEPARTMENT_ROLE_IDS`, `POSITION_ROLE_IDS`, `ROLES_TO_CLEANUP_IDS`, `PROTECTED_ROLE_IDS`, `DIVIDER_*`.
- **Лимиты:** `BUTTON_COOLDOWN_SECONDS`, `APPLICATION_DAILY_LIMIT`, `RESIGNATION_DAILY_LIMIT`, `STAFF_REQUEST_DAILY_LIMIT`.

Связь: igramaga.dev
