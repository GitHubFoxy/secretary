#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
# Ни пользовательский профиль, ни дисплей, ни сеть Host внутрь не подключаются.
exec timeout 120 bwrap --unshare-all --die-with-parent --clearenv \
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib /lib64 --symlink usr/bin /bin \
  --ro-bind /etc/fonts /etc/fonts --ro-bind /etc/hosts /etc/hosts \
  --dev /dev --proc /proc --tmpfs /tmp --dir /tmp/.X11-unix \
  --setenv __EGL_VENDOR_LIBRARY_FILENAMES /usr/share/glvnd/egl_vendor.d/50_mesa.json \
  --ro-bind "$PWD" /site --setenv PATH /usr/bin --setenv HOME /tmp --setenv LANG C.UTF-8 \
  --chdir /site xvfb-run -a -s '-screen 0 1200x850x24 -extension GLX' python3 -B /site/browser_fixture.py
