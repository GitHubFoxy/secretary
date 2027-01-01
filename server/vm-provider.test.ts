import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test.skipIf(!((process.platform === 'darwin' && process.arch === 'arm64') ||
    (process.platform === 'linux' && process.arch === 'x64')))('Lima создаёт приватную VM один раз и передаёт команды только в stdin гостя', async () => {
  const home = mkdtempSync(join(tmpdir(), 'secretary-vm-'));
  const root = join(home, '.secretary/vm');
  const bin = join(root, 'runtime-2.3.2/bin');
  try {
    mkdirSync(bin, {recursive:true});
    writeFileSync(join(bin,'qemu-system-x86_64'), '#!/bin/sh\nexit 1', {mode:0o700});
    writeFileSync(join(bin,'limactl'), `#!/bin/sh
set -eu
[ "$LIMA_HOME" = "$HOME/.secretary/vm/lima" ]
echo "$*" >> trace
case "$1" in
  start) mkdir -p "$LIMA_HOME/vm"; touch "$LIMA_HOME/vm/lima.yaml";;
  shell) cat;;
esac`, {mode:0o700});
    const program = `
      import { limaProvider as vm } from './vm-provider';
      await vm.start();
      await vm.stop();
      await vm.start();
      console.log(await vm.exec('echo "$HOME" | head', AbortSignal.timeout(2000)));
      await vm.stop();`;
    const child = Bun.spawn([process.execPath, '-e', program], {
      cwd:import.meta.dir, env:{...process.env,HOME:home,PATH:bin+':'+process.env.PATH}, stdout:'pipe', stderr:'pipe'
    });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit,err).toBe(0);
    expect(out.trim()).toBe('echo "$HOME" | head');
    const trace = readFileSync(join(root,'trace'),'utf8').trim().split('\n');
    expect(trace.filter(line=>line.startsWith('start'))).toEqual(['start -y --name=vm vm.yaml', 'start -y vm']);
    expect(trace.filter(line=>line.startsWith('stop'))).toEqual(['stop vm','stop vm']);
    expect(trace.join('\n')).not.toContain('echo');
    const template = readFileSync(join(root,'vm.yaml'),'utf8');
    expect(template).toContain('mounts: []');
    expect(template).toContain('forwardAgent: false');
    expect(template).toContain('ignore: true');
  } finally { rmSync(home,{recursive:true,force:true}); }
});
