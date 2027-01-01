"""Sample only the blank margin of the disposable Xvfb display."""
import sys
import time
from pathlib import Path
from ctypes import CDLL, c_ulong, c_void_p

if Path.cwd() != Path("/site") or Path("/sys/class/net").exists():
    raise SystemExit("Run only inside check-browser.sh")

x = CDLL("libX11.so.6")
x.XOpenDisplay.restype = c_void_p
display = c_void_p(x.XOpenDisplay(None))
if not display:
    raise SystemExit("Missing Xvfb display")
x.XDefaultRootWindow.restype = c_ulong
root = c_ulong(x.XDefaultRootWindow(display))
x.XGetImage.restype = c_void_p

x.XGetPixel.restype = c_ulong


def margin():
    image = c_void_p(x.XGetImage(display, root, 6, 480, 1, 1, c_ulong(-1), 2))
    if not image:
        raise SystemExit("Cannot read margin")
    color = x.XGetPixel(image, 0, 0) & 0xFFFFFF
    x.XDestroyImage(image)
    return color


if sys.argv[1] == "dialog":
    # Report only transitions of the modal backdrop. Never inspect input fields.
    marker = Path("/tmp/manager-margin")
    if marker.exists():
        print("closed" if margin() == int(marker.read_text()) else "open")
    else:
        marker.write_text(str(margin()))
else:
    for _ in range(30):
        state = {0x2256BE: "ready", 0xEFF4FB: "waiting"}.get(margin(), "layout-mismatch")
        if state == "ready":
            break
        time.sleep(0.1)
    print(state)
x.XCloseDisplay(display)
