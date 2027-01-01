"""Verify the Chromium renderer inside the fixture PID namespace."""
from pathlib import Path


def status(proc):
    return dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines())


def verify_renderer():
    baseline = int(status(Path("/proc/self"))["Seccomp_filters"])
    found = 0
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            # Chromium can rewrite argv as one space-separated process title.
            args = (proc / "cmdline").read_bytes().replace(b"\0", b" ").split()
            if b"--type=renderer" not in args:
                continue
            fields = status(proc)
        except (FileNotFoundError, ProcessLookupError):
            continue
        if fields["Name"].strip() not in ("chromium", "CrRendererMain"):
            continue
        filters = int(fields["Seccomp_filters"])
        levels = len(fields["NSpid"].split())
        if (int(fields["NoNewPrivs"]) != 1 or int(fields["Seccomp"]) != 2 or
                filters <= baseline or int(fields["CapEff"], 16) or levels < 2):
            raise SystemExit("Renderer sandbox checks failed")
        print(f"renderer pid={proc.name} NoNewPrivs=1 Seccomp=2 filters={filters} "
              f"baseline={baseline} CapEff=0 pid_levels={levels}")
        found += 1
    if not found:
        raise SystemExit("No Chromium renderer identified")


if __name__ == "__main__":
    if Path.cwd() != Path("/site") or Path("/sys/class/net").exists():
        raise SystemExit("Run only inside check-browser.sh")
    verify_renderer()
