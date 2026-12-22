import { VoiceCalls } from './calls';
import { openDatabase } from './database';
import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cameraRequests } from './camera';

test('кадр приходит только от клиента с камерой и сохраняется на Host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'camera-'));
  try {
    const camera = cameraRequests(root, 100);
    let id = '';
    const client = (message: any) => { id = message.id; };
    const other = () => {};
    expect(() => camera.request(client)).toThrow('Камера не включена');
    camera.set(client, true);
    expect(() => camera.request(other)).toThrow("Камера не включена");
    camera.set(other, true);
    const result = camera.request(client);
    const data = Buffer.from([255,216,255,1,2,3]).toString('base64');
    await camera.reply(other, id, {type:'image/jpeg', data}, null);
    await camera.reply(client, id, {type:'image/jpeg', data}, null);
    expect(await readFile(await result)).toEqual(Buffer.from(data, 'base64'));
    const interrupted = camera.request(client);
    camera.remove(client);
    await expect(interrupted).rejects.toThrow('Камера не включена');
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('смена звонка на одном сокете отзывает камеру и ожидающий кадр, повтор старта сохраняет их', async () => {
  const db = openDatabase(':memory:');
  const camera = cameraRequests('/nonexistent');
  const calls = new VoiceCalls(db, () => {}, camera.remove);
  const frames:string[] = [];
  const send = (event:any) => { frames.push(event.id); };
  const first = {id:1, callId:crypto.randomUUID()};
  const next = {id:1, callId:crypto.randomUUID()};
  try {
    calls.start(first, send);
    camera.set(send, true);
    calls.start(first, send);
    const pending = camera.request(send);
    calls.start(next, send);
    await camera.reply(send, frames[0], null, 'Поздний ответ');
    await expect(pending).rejects.toThrow('Камера не включена');
    expect(() => camera.request(send)).toThrow('Камера не включена');
    camera.set(send, true);
    const current = camera.request(send);
    await camera.reply(send, frames[0], null, 'Старый кадр');
    await camera.reply(send, frames[1], null, 'Ответ нового звонка');
    await expect(current).rejects.toThrow('Ответ нового звонка');
    calls.end({...next,durationMs:100}, send);
    expect(() => camera.request(send)).toThrow('Камера не включена');
  } finally { db.close(); }
});
