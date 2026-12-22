# Проверки выполняются до первого обращения к adb, включая запуск сервера.
if [[ ! -f /run/reattach-host-net || $(readlink /proc/self/ns/net) == "$(< /run/reattach-host-net)" ||
      ! $(pwd -P) =~ ^/tmp/composer-test\.[[:alnum:]]{8}$ || $PWD != "$(pwd -P)" ||
      $PWD/fixture != "$(realpath "$(dirname "$0")")" || ${HOME:-} != "$PWD/home" ||
      ${ANDROID_SERIAL:-} != emulator-5584 ]]; then
  echo 'Внутренний сценарий доступен только в изоляции run.sh' >&2
  exit 2
fi

check_emulator() {
  [[ $(adb shell getprop ro.kernel.qemu) == 1 && $(adb emu avd name | head -n1 | tr -d '\r') == route ]] || {
    echo 'Ожидался отдельный эмулятор route' >&2
    exit 1
  }
}
