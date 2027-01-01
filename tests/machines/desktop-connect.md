# Secretary Connect Desktop

Одна локальная установка на пользователя Windows или Linux, один доверенный Host. Требуется Bun (проверочная версия 1.3.5). Берите файлы из проверенной версии Host. Установщик копирует только автономный TypeScript-файл, без служб, повышения прав и запуска сторонних CLI. Не запускайте его от администратора.

## Установка

В Linux из корня репозитория выполните

```sh
bun server/node-desktop.ts install
agent="$HOME/.secretary-connect/desktop.ts"
bun "$agent" pair https://host.example
bun "$agent" run
```

В Windows PowerShell используйте

```powershell
bun .\server\node-desktop.ts install
$agent = Join-Path $HOME '.secretary-connect\desktop.ts'
bun $agent pair https://host.example
bun $agent run
```

Подставьте адрес своего Host. Введите одноразовый код в скрытый запрос pair. Не передавайте код аргументом. Установка не перезаписывает существующий файл. Для обновления сначала остановите агент. В каталоге установки находятся также приватные данные доверия. Не синхронизируйте его с другими компьютерами. В Linux нужен приватный каталог 0700, в Windows защита зависит от ACL профиля пользователя.

Из второго терминала той же учётной записи в корне исходников:

```text
bun server/node-desktop.ts status
bun server/node-desktop.ts allow https://host.example
bun server/node-desktop.ts deny
bun server/node-desktop.ts stop
bun server/node-desktop.ts forget
```

- По умолчанию проверка запрещена. Только локальный allow с совпадающим адресом даёт постоянное разрешение на создание, чтение и удаление синтетического файла во временном подкаталоге агента. Проверка не доказывает доступ к дисплею, клавиатуре, рабочим файлам или авторизациям. Агент не принимает пути, скрипты, скриншоты или задания моделей.
- deny снимает разрешение. stop приостанавливает подключение до ручного run. Автоматический повтор соединения после сетевого сбоя действует, пока работает агент. После завершения через Ctrl+C сохранённое доверие остаётся.
- Опционально после установки используйте `bun server/node-desktop.ts autostart on` для входа в графический сеанс Linux через XDG или Windows через HKCU Run. Для удаления записи используйте `autostart off`. Автозапуск не отменяет stop. Установленный Bun должен оставаться доступен по прежнему пути.
- revokeNode на Host аннулирует привязку. Агент удаляет доверие при получении отказа Host. При недоступном Host командой forget можно удалить локальную привязку. Она не отзывает доступ на Host. Перед новым сопряжением отзовите прежнюю машину и отключите ненужный автозапуск.

## WebSocket владельца

Наличие функции показывает `hello.desktopNode === 1`. Каждый запрос использует обычный `requestId`. Доступа из MCP нет.

| Команда | Поля | Ответ |
| --- | --- | --- |
| pairDesktopNode | name | code, expiresAt (Unix мс, 10 минут) |
| desktopProbe | nodeId, session | confirmed: true |
| desktopStop | nodeId, session | confirmed: true |
| desktopAudit | nodeId | events: [{at,event}] |
| revokeNode | nodeId | обычный reply |

В событии nodes фильтруйте машины по `mode === "desktop"`. При online доступно поле `desktop: {session, capability: "workspaceProbe", allowed}`. Для запроса берите последнее значение desktop.session. При смене session сбрасывайте подтверждение. Probe доступен только при allowed. Стоп доступен и без разрешения. Подтверждение стопа означает запись паузы на Node, отключение отражает следующее событие nodes. Ошибка, тайм-аут или обрыв не подтверждают результат. Не повторяйте действие автоматически. Обычная Node и Mac #308 по-прежнему используют pairNode.

Аудит Host хранит до 2000 событий суммарно и возвращает последние 50 для выбранного узла, новые первыми. В базе только внутренний ID узла, время Unix в миллисекундах и фиксированный тип события. Нет данных файлов, путей или содержимого запросов.

## Проверка

На Linux с Bubblewrap и Bun из корня репозитория:

```sh
bwrap --unshare-all --die-with-parent --clearenv \
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib /lib64 --symlink usr/bin /bin \
  --proc /proc --dev /dev --tmpfs /tmp --dir /tmp/home --setenv HOME /tmp/home \
  --ro-bind "$PWD/server" /src/server --ro-bind "$PWD/tests/machines" /src/tests/machines \
  --ro-bind "$(command -v bun)" /bin-tools/bun --setenv PATH /bin-tools:/usr/bin \
  --chdir /src --setenv CONNECT_OFFLINE 1 /bin-tools/bun tests/machines/desktop-connect.ts
```

Тест использует изолированные HOME и loopback, настоящий Host и CLI, синтетическое сопряжение и запись XDG в тестовом профиле. Запуск графической сессии при входе и Windows требуют отдельной проверки.
