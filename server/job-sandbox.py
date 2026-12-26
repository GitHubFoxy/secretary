# Passed verbatim to isolated system Python, never loaded from the project.
import os
import stat
import subprocess
import sys
import tarfile
from pathlib import Path

unit, bun, folder, test = sys.argv[1:]
group = Path('/sys/fs/cgroup' + Path('/proc/self/cgroup').read_text().strip().removeprefix('0::'))
cpu, period = (group / 'cpu.max').read_text().split()
if (group.name != unit or int(cpu) > int(period)
        or int((group / 'memory.max').read_text()) > 1073741824
        or int((group / 'pids.max').read_text()) > 128):
    sys.exit(125)

# Cancellation before registration closes the pipe. Never execute on EOF.
print('ready', flush=True)
nonce = sys.stdin.buffer.read(32)
if len(nonce) != 32:
    sys.exit(125)
null = os.open('/dev/null', os.O_RDONLY)
os.dup2(null, 0)
base = ['/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--unshare-net',
        '--unshare-pid', '--disable-userns', '--die-with-parent', '--new-session',
        '--clearenv', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
        '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', '/bin', '--symlink', 'usr/lib', '/lib64']
flags = os.O_RDONLY | os.O_NOFOLLOW


def open_dir(path):
    if path.anchor != '/' or '..' in path.parts:
        sys.exit(125)
    fd = os.open('/', flags | os.O_DIRECTORY)
    for part in path.parts[1:]:
        child = os.open(part, flags | os.O_DIRECTORY, dir_fd=fd)
        os.close(fd)
        fd = child
    return fd


def metadata(directory, name):
    fd = os.open(name, flags | os.O_NONBLOCK, dir_fd=directory)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        sys.exit(125)
    with os.fdopen(fd, 'rb') as stream:
        line = stream.read(4097)
    if len(line) > 4096 or not line.endswith(b'\n') or line.count(b'\n') != 1:
        sys.exit(125)
    return line[:-1].decode()


repo = open_dir(Path(folder))
try:
    common = head_dir = os.open('.git', flags | os.O_DIRECTORY, dir_fd=repo)
except NotADirectoryError:
    # Only Git's absolute, reciprocal registration. Never follow commondir or mount the parent checkout.
    link = metadata(repo, '.git')
    admin = Path(link.removeprefix('gitdir: '))
    if '..' in admin.parts or link != 'gitdir: ' + str(admin) or admin.parts[-3:-1] != ('.git', 'worktrees'):
        sys.exit(125)
    common = open_dir(admin.parent.parent)
    records = os.open('worktrees', flags | os.O_DIRECTORY, dir_fd=common)
    head_dir = os.open(admin.name, flags | os.O_DIRECTORY, dir_fd=records)
    if metadata(head_dir, 'commondir') != '../..' or metadata(head_dir, 'gitdir') != str(Path(folder) / '.git'):
        sys.exit(125)

# A synthetic bare repo prevents local config, filters and hooks from running.
archive = base + ['--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind', '/usr/bin/git', '/bin/git',
                  '--dir', '/repo', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1']
fds = []
for name in ['HEAD', 'objects', 'refs', 'packed-refs']:
    try:
        fd = os.open(name, flags | os.O_NONBLOCK, dir_fd=head_dir if name == 'HEAD' else common)
    except FileNotFoundError:
        if name == 'packed-refs':
            continue
        raise
    fds.append(fd)
    archive += ['--ro-bind-fd', str(fd), '/repo/' + name]
archive += ['/bin/git', '--git-dir=/repo', 'archive', '--format=tar', 'HEAD']
sandbox = base + ['--ro-bind', bun, '/bin/bun', '--dir', '/project', '--chdir', '/project']
for lib in ['ld-linux-x86-64.so.2', 'libc.so.6', 'libpthread.so.0', 'libdl.so.2', 'libm.so.6']:
    sandbox += ['--ro-bind', '/usr/lib/' + lib, '/usr/lib/' + lib]

# Only tracked source files enter the test namespace. No host directory is writable.
files = set()
total = 0
with subprocess.Popen(archive, stdout=subprocess.PIPE, pass_fds=fds) as proc:
    with tarfile.open(fileobj=proc.stdout, mode='r|') as tar:
        for entry in tar:
            name = entry.name
            if not entry.isfile() or not name.endswith(('.ts','.js','.tsx','.jsx','.mjs','.cjs','/package.json')) and name not in ('package.json', 'server/job-sandbox.py'):
                continue
            if any(not part or part.startswith('.') for part in name.split('/')):
                continue
            total += entry.size
            if total > 64*1024*1024 or len(files) >= 2048 or name in files:
                sys.exit(125)
            data = os.memfd_create('source', 0)
            with os.fdopen(data, 'wb', closefd=False) as out:
                out.write(tar.extractfile(entry).read())
            os.lseek(data, 0, 0)
            sandbox += ['--file', str(data), '/project/' + name]
            files.add(name)
    while proc.stdout.read(65536):
        pass
    if proc.wait() or test not in files:
        sys.exit(125)
print('start', flush=True)
code = subprocess.call(sandbox + ['/bin/bun', '--no-install', 'test', './' + test], close_fds=False)
# systemd-run may report zero for a unit stopped by BindsTo.
os.write(1, nonce + str(code).zfill(4).encode('ascii'))
sys.exit(code if code >= 0 else 1)
