"""Manual, trusted RouteActivity smoke. No CI, no paired Secretary Node."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import signal
import socket
import subprocess as sp
import sys
import tempfile
import threading
import time

clock = time.monotonic
MAC = sys.platform == 'darwin'
SSH = ['ssh', '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
       '-oClearAllForwardings=yes', '-oForwardX11=no', '-oSendEnv=-*', '-oForwardAgent=no', '-oConnectTimeout=10', 'macbook']


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def verify(data, digest):
    require(hashlib.sha256(data).hexdigest() == digest, 'APK SHA-256 mismatch')


def sample(report, initial=False):
    if MAC:
        level = int(sp.check_output(['/usr/sbin/sysctl', '-n', 'kern.memorystatus_vm_pressure_level']))
        report['max_pressure'] = max(level, report.get('max_pressure', 0))
        require(level == 1, 'macOS memory pressure')
    else:
        available = int(re.search(r'MemAvailable:\s+(\d+)', Path('/proc/meminfo').read_text())[1]) // 1024
        report['min_available_mb'] = min(available, report.get('min_available_mb', available))
        require(available >= (3000 if initial else 512), 'Host low memory')


@contextlib.contextmanager
def process(command, env, log):
    with log.open('wb') as out:
        child = sp.Popen(command, env=env, stdin=sp.DEVNULL, stdout=out, stderr=out,
                         start_new_session=True)
    try:
        yield child
    finally:
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(child.pid, sig)
            except ProcessLookupError:
                break
            try:
                child.wait(8)
            except sp.TimeoutExpired:
                continue
        child.wait(5)


def free(port, cleanup=False):
    with socket.socket() as sock:
        if cleanup:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(('127.0.0.1', port))
            return sock.getsockname()[1]
        except OSError:
            return None


def ready(predicate, seconds, processes):
    end = clock() + seconds
    while clock() < end:
        for child, log in processes:
            if child.poll() is not None:
                raise RuntimeError(log.read_text(errors='replace')[-1200:])
        if predicate():
            return
        time.sleep(1)
    raise TimeoutError(predicate.__name__)


def exercise(adb, report):
    start = clock()
    adb('install', 'test.apk', timeout=120)
    report['install'] = clock() - start
    start = clock()
    adb('shell', 'am', 'start', '-W', '-n', 'ru.scrtrbot.app/.RouteActivity')

    def complete():
        messages = adb('logcat', '-d', '-v', 'raw', '-s', 'RouteTest:I')
        require(not re.search('ABORT|FAIL ', messages), messages[-1500:])
        if 'DONE failures=' in messages:
            require('DONE failures=0' in messages and 'PASS reattached' in messages, messages)
            report['passes'] = [line for line in messages.splitlines() if line.startswith('PASS ')]
            return True

    ready(complete, 90, [])
    adb('shell', 'pidof', 'ru.scrtrbot.app')
    audio = adb('shell', 'dumpsys', 'audio')
    require('Audio Focus stack entries' in audio and
            re.search(r'abandonAudioFocus\(\).*ru\.scrtrbot\.app\.CallAudioRoute', audio),
            'missing audio focus evidence')
    stack = audio.split('Audio Focus stack entries', 1)[1].split('Events log: focus commands')[0]
    require('ru.scrtrbot.app' not in stack, 'audio focus leak')
    report.update(smoke=clock() - start, focus='released')


def run_avd(root, sdk, report, stack):
    api, tag, abi = (36, 'google_apis_playstore', 'arm64-v8a') if MAC else (35, 'google_apis', 'x86_64')
    image = f'system-images/android-{api}/{tag}/{abi}/'
    require((sdk / image / 'system.img').is_file(), 'missing SDK image')
    name = 'route' + secrets.token_hex(6)
    port = next(p for p in secrets.SystemRandom().sample(range(5586, 5682, 2), 48)
                if free(p) and free(p+1))
    server = free(0)
    serial = f'emulator-{port}'
    report.update(name=name, ports=[port, port+1, server], api=api, abi=abi, tag=tag)
    folder = root / '.android/avd'
    avd = folder / (name + '.avd')
    avd.mkdir(parents=True)
    (folder / (name + '.ini')).write_text(f'path={avd}\ntarget=android-{api}\n')
    (avd / 'config.ini').write_text(f"""AvdId={name}
avd.ini.displayname={name}
abi.type={abi}
hw.cpu.arch={'arm64' if MAC else abi}
hw.cpu.ncore=2
hw.ramSize=2048
hw.lcd.width=640
hw.lcd.height=1280
hw.lcd.density=320
hw.keyboard=yes
hw.gpu.enabled=yes
hw.mainKeys=no
disk.dataPartition.size=4G
image.sysdir.1={image}
tag.id={tag}
""")
    env = dict(PATH='/usr/bin:/bin:/usr/sbin:/sbin', HOME=str(root), TMPDIR=str(root),
               ANDROID_HOME=str(sdk), ANDROID_AVD_HOME=str(folder), ANDROID_USER_HOME=str(folder.parent),
               ANDROID_EMULATOR_HOME=str(folder.parent), ANDROID_ADB_SERVER_PORT=str(server),
               ADB_LOCAL_TRANSPORT_MAX_PORT='1', ADB_MDNS_AUTO_CONNECT='0',
               ANDROID_EMULATOR_USE_SYSTEM_LIBS='0', LANG='en_US.UTF-8')
    client = [str(sdk / 'platform-tools/adb'), '-P', str(server)]
    processes = []

    def launch(args, filename):
        log = root / filename
        child = stack.enter_context(process(args, env, log))
        processes.append((child, log))
        return child

    daemon = launch(client + ['--one-device', name, 'server', 'nodaemon'], 'adb.log')
    ready(lambda: not free(server), 15, processes)

    def adb(*args, timeout=20, optional=False):
        require(daemon.poll() is None, 'private ADB stopped')
        reply = sp.run(client + ['-s', serial, *args], env=env, timeout=timeout,
                       stdout=sp.PIPE, stderr=sp.PIPE, text=True, stdin=sp.DEVNULL)
        if not optional:
            require(not reply.returncode, reply.stderr[-500:] or reply.stdout[-500:])
        return reply.stdout.strip()

    start = clock()
    launch([str(sdk / 'emulator/emulator'), '@' + name, '-port', str(port),
                     '-cores', '2', '-memory', '2048', '-no-window', '-no-snapshot', '-no-audio',
                     '-no-boot-anim', '-no-metrics', '-gpu', 'swiftshader_indirect'], 'emu.log')

    def booted():
        return adb('shell', 'getprop', 'sys.boot_completed', optional=True) == '1'

    try:
        ready(booted, 300, processes)
    except TimeoutError:
        print((root / 'emu.log').read_text(errors='replace')[-1000:], file=sys.stderr)
        raise
    require(adb('shell', 'getprop', 'ro.kernel.qemu') == '1' and
            adb('emu', 'avd', 'name').splitlines()[0] == name and
            adb('shell', 'getprop', 'ro.build.version.sdk') == str(api) and
            adb('shell', 'getprop', 'ro.product.cpu.abi') == abi, 'unexpected device')
    report['boot'] = clock() - start
    adb('shell', 'input', 'keyevent', '82')
    exercise(adb, report)


def worker(sdk, digest):
    # A non-listening socket is also a lock across different SSH clients.
    with socket.socket() as lock:
        lock.bind(('127.0.0.1', 45821))
        signal.alarm(60)
        try:
            print('ready', flush=True)
            data = sys.stdin.buffer.read()
            verify(data, digest)
            print('verified', flush=True)
            run_verified(sdk, digest, data)
        finally:
            signal.alarm(0)


def run_verified(sdk, digest, data):
    report = dict(sha256=digest)
    sample(report, True)
    stop = threading.Event()

    def watch():
        while not stop.wait(2):
            try:
                sample(report)
                print('alive', flush=True)
            except Exception:
                os.kill(os.getpid(), signal.SIGTERM)
                return

    def cancel(sig, frame):
        raise RuntimeError(f'aborted ({sig})')

    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGALRM):
        signal.signal(sig, cancel)
    signal.alarm(540)
    previous = Path.cwd()
    cleanup = clock()
    root = None
    try:
        with tempfile.TemporaryDirectory(prefix='route-', dir='/tmp') as tmp:
            root = Path(tmp).resolve()
            os.chdir(root)
            (root / 'test.apk').write_bytes(data)
            threading.Thread(target=watch, daemon=True).start()
            with contextlib.ExitStack() as stack:
                try:
                    run_avd(root, sdk, report, stack)
                finally:
                    stop.set()
                    signal.alarm(0)
                    os.chdir(previous)
                    cleanup = clock()
    finally:
        report['cleanup'] = clock() - cleanup
        report['removed'] = root is not None and not root.exists()
        report['ports_free'] = all(free(p, cleanup=True) for p in report.get('ports', []))
        print('result', flush=True)
        print(json.dumps(report), flush=True)
    require(report['removed'] and report['ports_free'], 'cleanup incomplete')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('target', choices=['local', 'mac'])
    parser.add_argument('apk', type=Path)
    parser.add_argument('--trusted-sha256', required=True)
    args = parser.parse_args()
    require(not any(os.getenv(k) for k in ('GITHUB_ACTIONS', 'CI')), 'manual only')
    start = clock()
    data = args.apk.read_bytes()
    verify(data, args.trusted_sha256)
    source = Path(__file__).read_text()
    work = tempfile.TemporaryDirectory(prefix='route-host-', dir='/tmp')
    if args.target == 'mac':
        source += f"\nworker(Path.home()/'Library/Android/sdk', '{args.trusted_sha256}')"
        policy = '''(version 1)(allow default)
            (deny network-outbound)(allow network-outbound (remote ip "localhost:*"))
            (deny file-read* file-write* (subpath (param "PRIVATE_HOME")))
            (allow file-read* (subpath (param "SDK")))'''
        command = SSH + ['cd /private/tmp && exec /usr/bin/sandbox-exec -D PRIVATE_HOME="$HOME" '
                         '-D SDK="$HOME/Library/Android/sdk" -p ' + shlex.quote(policy)
                         + ' /usr/bin/python3 -I -c ' + shlex.quote(source)]
    else:
        source += f"\nworker(Path('/sdk'), '{args.trusted_sha256}')"
        command = ['bwrap', '--unshare-user', '--unshare-net', '--unshare-pid', '--die-with-parent',
                   '--clearenv', '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
                   '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib64',
                   '--symlink', 'usr/lib', '/lib', '--proc', '/proc', '--dev', '/dev',
                   '--dev-bind', '/dev/kvm', '/dev/kvm', '--bind', work.name, '/tmp', '--tmpfs', '/run',
                   *[arg for part in ('emulator', 'platform-tools', 'system-images')
                     for arg in ('--ro-bind', str((Path(os.environ['ANDROID_HOME']) / part).resolve()), '/sdk/' + part)],
                   '--chdir', '/tmp',
                   '/usr/bin/python3', '-I', '-c', source]
    with work, sp.Popen(command, stdin=sp.PIPE, stdout=sp.PIPE) as runner:
        watchdog = threading.Timer(600, runner.kill)
        watchdog.daemon = True
        watchdog.start()

        def marker():
            return runner.stdout.readline().strip()
        require(marker() == b'ready', 'worker failed to start')
        sending = clock()
        runner.stdin.write(data)
        runner.stdin.close()
        require(marker() == b'verified', 'worker rejected APK')
        received = clock()
        response = marker()
        while response == b'alive':
            response = marker()
        require(response == b'result', 'connection lost, cleanup not confirmed')
        returning = clock()
        result = runner.stdout.read()
        rc = runner.wait()
        watchdog.cancel()
        finish = clock()
        print(result.decode().strip())
        print(json.dumps(dict(target=args.target, setup=sending-start, upload=received-sending,
                              result=finish-returning, total=finish-start)))
        sys.exit(rc)


if __name__ == '__main__' and '__file__' in globals():
    # Abstract sockets release the lock even after an abrupt Host disconnect.
    with socket.socket(socket.AF_UNIX) as lock:
        lock.bind(f'\0secretary-route-{os.getuid()}')
        main()
