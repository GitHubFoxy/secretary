# Secretary Lab на отдельном эмуляторе

Стенд проверяет реальный путь от HTTP MCP через Host, WebSocket, WebView и Accessibility до интерфейса магазина и обратно. Вместо модели работает оператор в терминале. Все купоны и цены вымышлены. У магазина нет разрешений, сети, аккаунтов или обработчика оплаты. Приложение Rostic’s и действующие купоны здесь не проверяются.

## Подготовка

Используйте чистую копию того же публичного коммита, что и у APK, с Bun 1.3.5, JDK 21, Android SDK 36 и зависимостями из web/bun.lock. Для самостоятельной сборки в этой копии выполните

```bash
cd web
node_modules/.bin/vite build
node_modules/.bin/cap sync android
cd android
./gradlew --no-daemon --max-workers=1 :app:assembleControlLab :coupons:assembleDebug
```

Тестовая сборка Secretary Lab имеет идентификатор `ru.scrtrbot.app.lab`. Она проверяет подпись пакета `ru.scrtrbot.coupons`. Обе сборки должны использовать один тестовый ключ из отдельного Android user home. Не смешивайте APK разных сборщиков. Проверяйте каждый файл командой `apksigner verify --verbose --print-certs FILE.apk` и сравнивайте SHA-256 сертификатов и файлов с опубликованными для этой пары.

## Запуск

Выполняйте следующие шаги в одном изолированном окружении Linux с loopback, без USB, внешних сетевых интерфейсов, учётных записей, переменных с ключами и рабочего HOME. Подойдут отдельные пространства имён через bubblewrap с `--unshare-net --clearenv --dev /dev --dev-bind /dev/kvm /dev/kvm`, отдельным временным HOME и собственным SDK. Дайте доступ к каталогу проекта только на чтение. Внутри нужен новый разблокированный AVD с именем control, Android 15 (API 35), x86_64, без Play Store и без снимков.

Из корня проекта запустите в одном терминале эмулятор и Host. Подставьте локальные пути к двум проверенным APK.

```bash
export ANDROID_ADB_SERVER_PORT=5149 ANDROID_SERIAL=emulator-5630
adb start-server
emulator @control -port 5630 -no-snapshot -no-audio -no-metrics &
adb wait-for-device
adb shell 'until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 1; done'
adb emu avd name
adb install web/android/app/build/outputs/apk/controlLab/app-controlLab.apk
adb install web/android/coupons/build/outputs/apk/debug/coupons-debug.apk
adb reverse tcp:18430 tcp:18430
HOME=$(mktemp -d /tmp/secretary-control-XXXXXXXX) bun tests/android-control/host.ts
```

Host создаёт пустую базу и выводит одноразовый код. Слушатели доступны только на 127.0.0.1 внутри стенда. Порты 18430, 18431 и 18432 относятся к интерфейсу, MCP и предпросмотру соответственно. Для телефона пробрасывается только первый.

1. В Secretary Lab укажите вымышленное имя, Developer Edition и `http://localhost:18430`. Нажмите «Проверить», подключитесь и введите код. Не подключайте рабочий Host.
2. В специальных возможностях Android включите «Действия Secretary» именно для Secretary Lab. В главном чате введите `/android on` или откройте настройки чата и нажмите «Выбрать приложения». Выберите только демо и подтвердите доступ.
3. Отправьте в главном чате сообщение `lab`. После приглашения вводите в терминал по одному JSON-объекту. Первый запрос — `{"action":"capabilities"}`. Должно быть одно устройство с доступом к `rostics_demo`.

## Сценарий проверки

Замените R на `registration` из ответа, S — на новый `screen` последнего подтверждённого шага. Не повторяйте команду при неизвестном результате. Каждый запрос ниже отправляется отдельно, только после проверки ответа на предыдущий. Пример для пустой корзины

```jsonl
{"action":"open","target":"rostics_demo","registration":"R"}
{"action":"inspect","target":"rostics_demo","registration":"R"}
{"action":"scroll_down","target":"rostics_demo","registration":"R","screen":"S"}
{"action":"scroll_up","target":"rostics_demo","registration":"R","screen":"S"}
{"action":"input","target":"rostics_demo","registration":"R","screen":"S","element":"search","text":"Острые"}
{"action":"click","target":"rostics_demo","registration":"R","screen":"S","element":"add_1"}
{"action":"click","target":"rostics_demo","registration":"R","screen":"S","element":"show_cart"}
{"action":"back","target":"rostics_demo","registration":"R","screen":"S"}
```

Проверьте `status: verified`, состав и цену каждого предложения в `elements`. Прокручивайте до конца списка, пока не увидите четыре купона. Если после прокрутки список ещё движется, запросите `inspect` на остановившемся экране. №1 и №2 острые, с сырным соусом и без наггетсов. №1 стоит 249 ₽, №2 стоит 299 ₽. №3 содержит наггетсы, №4 не острый. Выберите более дешёвый подходящий вариант №1. После добавления проверьте `count` по всем позициям и наличие `coupon_1` в корзине. Не переходите к оформлению.

Проверьте отказ для старого S, неизвестного элемента, кнопки `checkout`, ввода цифр и смены окна. Нажмите «СТОП» поверх магазина. Проверьте `capabilities` и отсутствие дальнейших действий. Повторите подключение с явным согласием для проверки выключения экрана. Разблокировка не должна возобновлять доступ. Остановите ход пустой строкой в терминале. Для нового хода заново включите управление.

Отключите службу в специальных возможностях, завершите тестовый Host через Ctrl+C и остановите только тестовый AVD и его личный ADB внутри изолированного окружения. Закройте окружение и удалите временные данные стенда.
