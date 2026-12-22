# Проверка Multiple Machines

Нужны Git, tar и Bun (на Linux проверено с 1.3.5). Запускайте из корня репозитория на коммите со сценарием. Сценарий копирует сервер из исходного архива в три временных каталога и запускает Host и две Node на одной ОС. Системные службы, установщик дистрибутива и сборка интерфейса в проверку не входят.

## Linux и macOS

```bash
(
  set -euo pipefail
  d=$(mktemp -d)
  trap 'rm -rf "$d"' EXIT
  git archive HEAD | tar -xf - -C "$d"
  cd "$d"
  mkdir home
  env -i HOME="$d/home" PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin" bun tests/machines/machines-e2e.ts
)
```

## Windows PowerShell

Используйте локальный диск. Bun собирает синтетический CLI в claude.exe. Код сопряжения поступает через stdin. Интерактивный ввод не проверяется.

```powershell
$d = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))
try {
  git archive HEAD -o "$d/source.tar"
  if ($LASTEXITCODE) { throw 'git archive' }
  tar -xf "$d/source.tar" -C $d.FullName
  if ($LASTEXITCODE) { throw 'tar' }
  Push-Location $d.FullName
  try {
    bun tests/machines/machines-e2e.ts
    if ($LASTEXITCODE) { throw 'machines-e2e' }
  } finally { Pop-Location }
} finally { Remove-Item -LiteralPath $d.FullName -Recurse -Force }
```

## Что проверяет сценарий

У каждого процесса свой HOME и PATH с тестовым CLI. Host слушает loopback на отдельных портах HTTP, MCP и preview. Клиент входит через /pair и работает через /ws. Node используют /node/pair и /node. CLI читает stream-json из stdin, записывает текст и фактическую рабочую папку в журнал своей машины. Сценарий сверяет журналы с ожидаемой последовательностью и удаляет временные данные.

| Проверка | Наблюдение на Linux |
| --- | --- |
| Сопряжение | Две машины онлайн. Повтор кода даёт HTTP 403. Второй агент с тем же HOME завершается с кодом 1 |
| Создание Session | Относительный путь и отсутствующий codex отклонены. Папки с пробелами и claude работают |
| Маршрутизация | Ответы пришли в свои Session. Повтор clientMessageId не вызвал повторный запуск. Другая Session с тем же ключом получила ошибку |
| Обрыв после подтверждения | После остановки alpha в истории осталась одна пользовательская запись LONG |
| Очередь | Сразу после отправки получено событие очереди. Отмена до подключения не приводит к запуску. Пока alpha отключена, beta отвечает. До и после рестарта Host в очереди alpha лежат queued1 и queued2. После запуска alpha они прочитаны по порядку |
| Обрыв до подтверждения | beta прочитала NO_ACK, Host остановлен до первого события CLI. После автоматического подключения в истории одна запись uncertain |
| Отзыв | Агент alpha завершился. После второго рестарта Host старые данные доступа отвергнуты, отправка заблокирована, beta отвечает |

Ожидаемый код выхода 0. Итоговые чтения stdin на Linux совпали с ожиданием.

```text
alpha  first LONG queued1 queued2
beta   second independent NO_ACK survivor
host   local
```

На Linux отдельные тесты воспроизводят Windows hello, создание Session и выбор пути в форме. До исправления все три отклоняли путь с буквой диска. На macOS тот же сценарий выполняется в CI. На Windows отдельная проверка охватывает сопряжение Node, подключение и остановку тестового процесса с потомком. UNC не поддерживается. Браузер, TLS, физическая сеть и реальные модели в этот сценарий не входят.
