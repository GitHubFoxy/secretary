# Secretary

**Один чат, один помощник.** Даёшь Secretary Agent задачу — с телефона по кнопке Power или из браузера, — и он её делает: сам или поручив Specialists, которые работают параллельно на твоём Host.

Сейчас Secretary App — для разработчиков, у которых уже есть подписка Claude Code или Codex и своя Linux-машина. Specialist может распараллеливать работу: каждую фичу реализуют и проверяют в отдельном git worktree, затем Specialist сливает готовое (#33).

Перед работой прочитай `GLOSSARY.md` и нужные разделы `docs/architecture.md`. Открой только ADR, относящиеся к задаче. `docs/discovery.md`, `docs/plans/` и `docs/research/` — исторические материалы и гипотезы, не действующие требования. При расхождении проверь код, тесты и принятые ADR; явно сообщи о конфликте.

## Навигация по задаче

| Задача | Начни здесь | Проверка |
| --- | --- | --- |
| Доставка, остановка, очередь | `server/session.ts`, `queue.ts`, `sessions.ts`; `web/src/delivery.js`, `connection.js` | `server/session.test.ts`, `server/schedules.test.ts`, `web/src/delivery.test.js` |
| Harness, модели, команды | `server/harness.ts`, `claude.ts`, `codex.ts`, `opencode.ts`, `models.ts`, `model-policy.ts`, `commands.ts`, `json-rpc.ts` | `server/harness.test.ts`, `models.test.ts`, `model-policy.test.ts`, `commands.test.ts`, `json-rpc.test.ts` |
| История, поиск, проекция | `server/database.ts`, `search.ts`, `chat.ts`; `web/src/history.js`, `components/MessageList.svelte` | `server/database.test.ts`, `chat.test.ts`, `web/src/history.test.js` |
| Роли, MCP, память | `server/mcp.ts`, `sessions.ts`, `persona.ts`, `external-mcp.ts`, `memory.ts`, `skills.ts` | `server/mcp.test.ts`, `external-mcp.test.ts`, `memory.test.ts`, `skills.test.ts` |
| Вход, файлы и доверие | `server/auth.ts`, `index.ts`, `files.ts`, `preview.ts`; `web/public/onboarding.js`, `login-page.js` | `server/auth.test.ts`, `security-headers.test.ts`, `files.test.ts`, `web/src/login-page.test.js` |
| Заметки, черновики | `server/notes.ts`, `drafts.ts`; `web/src/notes.js`, `drafts.js`, `components/Notes.svelte` | `web/src/notes.test.js`, `drafts.test.js`, `server/session.test.ts` |
| Голос, медиа, Android | `server/voice.ts`, `speech.ts`, `smart-turn.ts`; `web/src/components/VoiceMode.svelte`, `Composer.svelte`; `web/android/app/src/main/java/ru/scrtrbot/app/` | профильные тесты, изолированный браузер, реальное устройство для нативных изменений |

Начинай с конкретного входа и соответствующих тестов, затем следуй по импортам. Не загружай весь репозиторий, сгенерированный протокол, lock-файлы или историю обсуждений без причины. Не копируй правила домена в новый слой.

## Устройство

- `server/` — Bun + TypeScript, без npm-зависимостей: `Bun.serve` (HTTP + WebSocket), `bun:sqlite`, адаптеры Claude Code и Codex, MCP для Secretary Agent.
- `web/` — Svelte 5 + Vite + Tailwind, без SvelteKit. Код на JavaScript.
- `web/android` — Capacitor-оболочка. Приложение загружает `https://app.scrtrbot.ru`, поэтому изменения интерфейса доходят до телефона без переустановки APK. Пересобирать APK нужно только при изменениях нативной части.
- Протокол Codex в `server/protocol/` сгенерирован: `codex app-server generate-ts --out <dir>`. Не правь его вручную.

## Разработка

- Запуск: `bun install --cwd web`, затем `bun run start`. Сервер слушает `127.0.0.1:3000`.
- На omarchy программа работает как пользовательская служба `secretary.service`. Изменения сервера вступают в силу после `systemctl --user restart secretary.service`.
- Публикация интерфейса: `bun run --cwd web build`. Открытые клиенты подхватывают новую версию сами.
- Зависимости: `bun install --cwd web --frozen-lockfile` (Bun 1.3.5 как в CI).
- Быстрый цикл: из нужного каталога `bun test <file.test.ts>` (или `.js`). Все тесты: `bun run test` из корня.
- Для промежуточных правок с известной базой используйте `bun run test:changed --base <целевая-ветка>`. При сомнении — `bun run verify`. См. [выбор тестов и пилот](docs/test-changed.md).
- Перед PR: `bun run verify` — обе группы тестов и сборка web во временный каталог, без публикации. CI запускает те же проверки отдельными server/web jobs; release не собирается при падении тестов.
- Не используй `bun run start`, `web build`, install/update или restart для проверки без явного согласия Owner: они могут затронуть рабочий Host. Для smoke test используй отдельные HOME, порты и сборку; для реальных harness и Android явно укажи, что проверено, а что нет.

## Как писать код

- Код должен читаться за один проход. Если задачу можно решить меньшим количеством кода, решай меньшим.
- Решай задачу из issue, а не соседние.
- Перед изменением спроси: должны ли эти части меняться вместе? Что меняется вместе — лежит рядом, по фиче, а не по слою. Что меняется по разным причинам — не связано.
- Не копируй логику и значения. У каждого правила одно место в коде.
- Явное лучше неявного: никаких глобальных флагов, порядка вызовов или соглашений, которые вызывающий должен «просто знать».
- Особый случай — `if` для одного значения, параметр для одного вызывающего, проглоченное исключение, retry или sleep — признак, что дизайн чего-то не учёл. Найди общее решение вместо ещё одного особого случая.
- Не пиши обёртки, которые только пересылают вызов, настройки и точки расширения «на будущее». Мёртвый код удаляй.
- Комментарий нужен, только когда код не может показать причину сам: внешнее ограничение, обход чужого бага. Не пересказывай код.
- Тест должен падать при регрессии и только тогда. Проверяй поведение, а не внутренности. Не пиши тесты, которые повторяют реализацию или не могут упасть.
- Главная проверка — наблюдаемое поведение: воспроизведи регрессию тестом, затем проверь исправление. Запуск приложения делай в изолированной среде. Не выдавай статический анализ или добавленный тест за успешный прогон.
- В PR кратко укажи изменение поведения, затронутые инварианты, команды и результаты проверок, оставшиеся риски. Не добавляй фиктивные успешные проверки.
- Новую зависимость добавляй, только когда без неё кода станет заметно больше.

## Задачи

Личные дела и идеи владельца ведёт только главный Secretary по скиллу `user-todo` через `secretary todo`. Не добавляй туда собственный план работы.

Задачи разработки ведутся в GitHub Issues репозитория `GitHubFoxy/secretary`, работа через `gh`.

Если владелец в контексте разработки говорит «добавь в бэклог», «запиши задачу» или что-то похожее, создай GitHub issue с меткой `needs-triage`. Не создавай для этого файлы в репозитории.
