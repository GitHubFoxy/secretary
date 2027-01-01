#!/bin/bash
set -euo pipefail
# Только внутри check-browser.sh с отдельным X-сервером.
[[ $PWD == /site && $HOME == /tmp && ! -e /tmp/test && ! -e /sys/class/net ]]
python3 -B site_demo.py &
server=$!
/usr/lib/chromium/chromium --no-sandbox --disable-gpu --disable-dev-shm-usage \
  --no-first-run --no-default-browser-check --disable-background-networking --disable-sync \
  --password-store=basic --user-data-dir=/tmp/test --window-size=1200,850 --window-position=0,0 \
  about:blank >/tmp/browser.log 2>&1 &
browser=$!
trap 'kill "$browser" "$server" 2>/dev/null || true; wait || true' EXIT

win=$(xdotool search --sync --onlyvisible --limit 1 --class chromium)
xdotool windowfocus "$win"
navigate(){
  xdotool key ctrl+l
  xdotool type --delay 35 "$1"
  xdotool key Return
  for i in {1..60}; do
    if [[ $(xdotool getwindowfocus getwindowname) == "$2 - Chromium" ]]; then return; fi
    sleep .25
  done
  echo 'Не удалось подтвердить страницу' >&2
  exit 1
}
sleep 2
navigate chrome://password-manager/passwords 'Password Manager'
sleep 4
# Добавление вымышленной записи через диалог Chromium 155, без чтения хранилища.
xdotool mousemove 906 226 click 1
sleep 1
xdotool type --delay 50 http://login.localhost:8765/
xdotool key Tab
xdotool type synthetic
xdotool key Tab
xdotool type syntheticfixture
sleep 1
xdotool mousemove 806 724 click 1
sleep 1
navigate http://other.localhost:8765/ 'Connect 403'
echo 'other.localhost:8765 — 403'
navigate http://login.localhost:8765/ 'Connect 200'
sleep 1
# На сайте только жест и переход к кнопке. Никакого ввода в поля формы.
xdotool mousemove 280 450 click 1
sleep 1
xdotool key Tab Escape Tab Escape Tab Return
sleep 2
[[ $(xdotool getwindowfocus getwindowname) == 'Connect 201 - Chromium' ]]
echo 'login.localhost:8765 — 200 → 201, пустой POST'
