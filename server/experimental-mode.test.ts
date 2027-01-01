import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuth } from './auth';

for (const [setting, command, initial] of [
  ['experimentalMode','setExperimentalMode',false],
  ['fastMode','setFastMode',false],
  ['intermediateReports','setIntermediateReports',true],
] as const) test(`Owner WS: ${setting} проверяет enabled, синхронизируется и возвращается при подключении`, async () => {
  const home = mkdtempSync(join(tmpdir(), 'secretary-mode-'));
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'index.ts')], {
    cwd: home, stdout: 'pipe', stderr: 'pipe',
    env: { HOME: home, SECRETARY_PORT: '0', SECRETARY_MCP_PORT: '0', SECRETARY_PREVIEW_PORT: '0' },
  });
  const sockets: WebSocket[] = [];
  try {
    const { value } = await proc.stdout.getReader().read();
    const url = new URL(new TextDecoder().decode(value).match(/http:\/\/[^\s]+/)![0]);
    const auth = openAuth(join(home, '.secretary'));
    const cookie = `secretary=${auth.pair(auth.createCode(), 'test')}`;
    const connect = () => {
      const socket = new WebSocket(`ws://${url.host}/ws`, {headers:{cookie, origin:url.origin}});
      sockets.push(socket);
      const next = (type: string) => new Promise<any>((resolve, reject) => {
        socket.onerror = reject;
        socket.onmessage = event => {
          const message = JSON.parse(event.data);
          if (message.type === type) resolve(message);
        };
      });
      return { next, send: (enabled: unknown) => socket.send(JSON.stringify({type:command, enabled})) };
    };
    const owner = connect();
    expect((await owner.next('hello'))[setting]).toBe(initial);
    const other = connect();
    expect((await other.next('hello'))[setting]).toBe(initial);
    const invalid = owner.next('error');
    owner.send('true');
    expect((await invalid).message).toContain('enabled');
    for (const enabled of [!initial, initial]) {
      const broadcasts = [owner.next(setting), other.next(setting)];
      owner.send(enabled);
      for (const message of await Promise.all(broadcasts)) expect(message).toEqual({type:setting, enabled});
      expect((await connect().next('hello'))[setting]).toBe(enabled);
      if (setting === 'intermediateReports') {
        const response = await fetch(new URL('/settings/agents/secretary',url), {headers:{cookie}});
        expect(response.status).toBe(200);
        const {system} = await response.json();
        expect(system.includes('значимом прогрессе')).toBe(enabled);
      }
    }
  } finally {
    for (const socket of sockets) socket.close();
    proc.kill();
    await proc.exited;
    rmSync(home, {recursive:true, force:true});
  }
}, 30_000);
