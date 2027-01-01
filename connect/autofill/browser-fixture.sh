#!/bin/bash
set -euo pipefail
# Только внутри check-browser.sh с отдельным X-сервером.
[[ $PWD == /site && $HOME == /tmp && ! -e /tmp/test && ! -e /sys/class/net ]]
/usr/lib/chromium/chromium --disable-gpu --disable-dev-shm-usage \
  --force-device-scale-factor=1 --force-color-profile=srgb --no-first-run --no-default-browser-check --disable-background-networking --disable-sync \
  --password-store=basic --user-data-dir=/tmp/test --window-size=1200,850 --window-position=0,0 \
  about:blank >/dev/null 2>/tmp/chromium-startup &
browser=$!
trap 'kill "$browser" ${server:+"$server"} 2>/dev/null || true; wait || true' EXIT

if ! win=$(timeout 15 xdotool search --sync --onlyvisible --limit 1 --class chromium); then
  echo 'Не удалось запустить Chromium в песочнице' >&2
  exit 1
fi
echo 'Окно Chromium открыто внутри Bubblewrap'
xdotool windowfocus "$win"
navigate(){
  xdotool key ctrl+l
  xdotool type --delay 35 "$1"
  xdotool key Return
  wait_title "$2"
}
wait_title(){
  for i in {1..60}; do
    title=$(xdotool getwindowname "$win")
    if [[ $title == "$1 - Chromium" ]]; then return; fi
    sleep .25
  done
  echo "Не подтверждён заголовок $1" >&2
  if [[ $title =~ ^Connect\ ([0-9]{3})\ -\ Chromium$ ]]; then
    echo "Последний статус: ${BASH_REMATCH[1]}" >&2
  fi
  exit 1
}
sleep 2
navigate chrome://password-manager/passwords 'Password Manager'
sleep 4
# Добавление вымышленной записи через диалог Chromium 155, без чтения хранилища.
dialog(){ python3 -B /site/button.py dialog; }
dialog
xdotool mousemove 906 226 click 1
sleep 1
[[ $(dialog) == open ]] || { echo 'Не подтверждено открытие диалога'; exit 1; }
echo 'Диалог создания записи открыт'
xdotool type --delay 50 http://login.localhost:8765/
xdotool key Tab
xdotool type synthetic
xdotool key Tab
[[ $(xdotool getwindowfocus getwindowname) == 'Password Manager - Chromium' ]]
python3 -B - <<'PYTHON' &
import secrets
import subprocess
from site_demo import DemoServer

password = secrets.token_hex(24)
with DemoServer(8765, password) as server:
    subprocess.run(["xdotool", "type", "--delay", "25", "--file", "-"],
                   input=password.encode(), check=True)
    del password
    open("/tmp/ready", "x").close()
    server.serve_forever()
PYTHON
server=$!
until [[ -f /tmp/ready ]]; do
  kill -0 "$server"
  sleep .1
done
sleep 1
xdotool mousemove 806 724 click 1
sleep 2
[[ $(dialog) == closed ]] || { echo 'Диалог остался открыт после сохранения'; exit 1; }
echo 'Диалог создания записи закрыт'
navigate http://other.localhost:8765/ 'Connect 403'
echo 'other.localhost:8765 — 403'
python3 -B /site/renderer.py
button_ready(){
  # Индикатор на левом поле страницы не зависит от высоты панели Chromium.
  local indicator
  indicator=$(python3 -B /site/button.py form) || exit 1
  echo "Состояние формы: $indicator"
  [[ $indicator != layout-mismatch ]] || exit 1
  [[ $indicator == ready ]]
}
for expected in 201 401; do
  navigate http://login.localhost:8765/ 'Connect 200'
  sleep 1
  # Жест открывает автозаполнение. Кнопка видна только при :autofill обоих полей.
  xdotool mousemove 280 450 click 1
  sleep 1
  # При отложенном заполнении Chromium предлагает единственную тестовую запись.
  if ! button_ready; then
    xdotool key Tab
    sleep .5
    xdotool key Down
    sleep .5
    xdotool key Return
    sleep 1
  fi
  xdotool key Escape
  button_ready || { echo 'Не появилась кнопка автозаполнения' >&2; exit 1; }
  xdotool key alt+j
  wait_title "Connect $expected"
  echo "login.localhost:8765 — 200 → $expected"
done
python3 -B /site/renderer.py
