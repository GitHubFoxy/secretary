"""Read one button-background pixel on the disposable Xvfb display."""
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
image = c_void_p(x.XGetImage(display, root, 510, 790, 1, 1, c_ulong(-1), 2))
if not image:
    raise SystemExit("Cannot read button indicator")
x.XGetPixel.restype = c_ulong
if x.XGetPixel(image, 0, 0) & 0xFFFFFF == 0x2256BE:
    print("ready")
x.XDestroyImage(image)
x.XCloseDisplay(display)
