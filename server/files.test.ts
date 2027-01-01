import { test, expect } from 'bun:test';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileResponse, filePath, saveFile, validateFiles } from './files';
import { chatMessage } from './chat';

test('сохраняет файлы с безопасными именами и проверяет метаданные', async () => {
  const root = await mkdtemp(join(tmpdir(), 'secretary-files-'));
  try {
    const request = () => new Request('http://localhost/files?name=..%2F..%2Ftest.pdf', {method:'POST', body:'PDF'});
    const first = await saveFile(request(), root);
    const second = await saveFile(request(), root);
    expect(first.name).toBe('test.pdf');
    expect(first.id).not.toBe(second.id);
    expect(await readFile(filePath(first, root), 'utf8')).toBe('PDF');
    expect(validateFiles([first], root)).toEqual([first]);
    expect(() => validateFiles([{...first, name:'../test.pdf'}], root)).toThrow();
    expect(() => validateFiles([{...first, size:4}], root)).toThrow();
    expect(() => validateFiles(Array(5).fill(first), root)).toThrow();
    expect(chatMessage({type:'user', message:{content:''}, images:[], files:[first]})).toEqual({kind:'user', text:'', images:[], files:[first]});
    expect((await saveFile(new Request('http://localhost/files?name=.', {method:'POST', body:'x'}), root)).name).toBe('file');
    const before = await readdir(join(root, 'files'));
    await expect(saveFile(new Request('http://localhost/files?name=big', {method:'POST', body:new Uint8Array(100 * 1024 * 1024 + 1)}), root)).rejects.toThrow();
    expect(await readdir(join(root, 'files'))).toEqual(before);
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('передаёт файл обоим harness и сохраняет его в очереди и истории', async () => {
  const root = await mkdtemp(join(tmpdir(), 'secretary-session-files-'));
  try {
    const script = `
      import { saveFile, filePath } from './files';
      import { openDatabase } from './database';
      import { Sessions } from './sessions';
      import { chatHistory } from './chat';
      import { strict as assert } from 'node:assert';
      const file = await saveFile(new Request('http://localhost/files?name=test.pdf', {method:'POST', body:'PDF'}));
      const db = openDatabase(':memory:');
      const calls = [];
      const turn = (options, text) => new Promise(resolve => calls.push({options, text, resolve}));
      const config = {turns:{claude:turn, codex:turn}, checkModel:async () => {}, onEvent() {}, onChange() {}};
      const sessions = new Sessions(db, config); sessions.load('/tmp/secretary');
      for (const harness of ['claude', 'codex']) {
        const session = await sessions.create({harness, model:'m', reasoning:null, folder:'/tmp'});
        session.send('', undefined, false, false, undefined, [file]);
        const call = calls.at(-1);
        assert.equal(call.text, 'Файл: ' + filePath(file) + ' (test.pdf, 3 байт)');
        const restored = new Sessions(db, config); restored.load('/tmp/secretary');
        assert.deepEqual(restored.get(session.id).queue.list()[0].files, [file]);
        call.options.onDispatching(); call.options.onAccepted(); call.resolve(true);
        assert.deepEqual(chatHistory(db, session.id, 20)[0].files, [file]);
        await Bun.sleep(0);
      }
    `;
    const child = Bun.spawn(['bun', '-e', script], {cwd:import.meta.dir, env:{...process.env, HOME:root}, stdout:'pipe', stderr:'pipe'});
    const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({status, stdout, stderr}).toEqual({status:0, stdout:'', stderr:''});
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('отдаёт сохранённый файл только по его uuid и имени', async () => {
  const root = await mkdtemp(join(tmpdir(), 'secretary-file-response-'));
  try {
    const photo = await saveFile(new Request('http://localhost/files?name=photo.jpg', {method:'POST', headers:{'Content-Type':'image/jpeg'}, body:'JPG'}), root);
    const page = await saveFile(new Request('http://localhost/files?name=page.html', {method:'POST', headers:{'Content-Type':'text/html'}, body:'<script>'}), root);
    const served = await fileResponse(photo.id, 'photo.jpg', false, root);
    expect(served?.headers.get('cache-control')).toBe('no-store');
    expect(served?.headers.get('content-type')).toBe('image/jpeg');
    expect(served?.headers.get('content-disposition')).toBe('inline');
    expect(await served?.text()).toBe('JPG');
    expect((await fileResponse(page.id, 'page.html', false, root))?.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''page.html");
    const preview = await fileResponse(page.id, 'page.html', false, root, true);
    expect(preview?.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(preview?.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(preview?.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(await fileResponse(photo.id, 'photo.jpg', false, root, true)).toBeNull();
    expect(await fileResponse(page.id, 'page.html', true, root, true)).toBeNull();
    expect((await fileResponse(photo.id, 'photo.jpg', true, root))?.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''photo.jpg");
    expect(await fileResponse(photo.id, '..%2F..%2Fphoto.jpg', false, root)).toBeNull();
    expect(await fileResponse(photo.id, '..', false, root)).toBeNull();
    expect(await fileResponse('../' + photo.id, 'photo.jpg', false, root)).toBeNull();
    expect(await fileResponse(photo.id, 'other.jpg', false, root)).toBeNull();
    expect(await fileResponse(photo.id, '%E0%A4%A', false, root)).toBeNull();
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('до 20 оригиналов только с соответствующими изображениями, смешанные вложения до четырёх', async () => {
  const root = await mkdtemp(join(tmpdir(), 'secretary-photos-'));
  try {
    const files = await Promise.all(Array.from({length:20}, (_, i) =>
      saveFile(new Request('http://localhost/files?name=' + i, {method:'POST', headers:{'content-type':'image/jpeg'}, body:new Uint8Array([255,216,255,i])}), root)));
    const photos = files.map((file, i) => ({type:'image/jpeg' as const, data:Buffer.from([255,216,255,i]).toString('base64'), originalId:file.id}));
    const frame = {...photos[3], originalId:undefined, video:{seconds:2, time:0}};
    const mixed = [...photos.slice(0,3), frame, {...frame, video:{seconds:2, time:1}}];
    expect(validateFiles(files.slice(0,3), root, mixed)).toHaveLength(3);
    expect(() => validateFiles(files.slice(0,4), root, mixed)).toThrow('4');
    expect(validateFiles(files.slice(0,4), root, [...photos.slice(0,3), {...frame, originalId:files[3].id}])).toHaveLength(4);
    for (const count of [5, 20]) {
      const originals = files.slice(0, count);
      expect(validateFiles(originals, root, photos.slice(0, count))).toEqual(originals);
    }
    expect(() => validateFiles(files, root)).toThrow('4');
    expect(() => validateFiles(files, root, photos.slice(1))).toThrow('4');
    expect(() => validateFiles([...files, files[0]], root, photos)).toThrow('20');
    expect(validateFiles(files.slice(0,4), root, photos.slice(0,3))).toHaveLength(4);
    expect(() => validateFiles(files.slice(0,5), root, photos.slice(0,4))).toThrow('4');
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('seek and resume return only requested bytes with the original privacy headers', async () => {
  const root = await mkdtemp(join(tmpdir(),'seek-'));
  try {
    const file = await saveFile(new Request('http://localhost/files?name=x.webm',{method:'POST',body:'0123456789'}),root);
    const read = (range:string) => fileResponse(file.id,file.name,false,root,false,range);
    for (const [range,expected] of [['bytes=3-5','345'],['bytes=8-','89'],['bytes=-3','789'],['bytes=9-90','9']]) {
      const result = await read(range);
      expect(result?.status).toBe(206);
      expect(result?.headers.get('Cache-Control')).toBe('no-store');
      expect(await result?.text()).toBe(expected);
    }
    expect((await read('bytes=10-'))?.headers.get('Content-Range')).toBe('bytes */10');
    expect((await read('bytes=-0'))?.status).toBe(416);
    expect((await read('bytes=1-3,6-7'))?.status).toBe(200);
  } finally { await rm(root,{recursive:true}); }
});

test('повтор POST после потери ответа и гонка дают один целый оригинал', async () => {
  const root = await mkdtemp(join(tmpdir(), 'upload-'));
  try {
    const headers = {'X-Upload-Id':crypto.randomUUID(), 'X-Upload-Size':'3', 'Content-Type':'image/png'};
    const upload = (body='png', scope='device') => saveFile(new Request('https://test/files?name=a.png', {method:'POST', headers, body}), root, scope);
    await expect(upload('p')).rejects.toThrow();
    const [a,b] = await Promise.all([upload(),upload()]);
    expect(b).toEqual(a);
    expect(await upload()).toEqual(a);
    await expect(upload('bad')).rejects.toThrow();
    expect(await readdir(join(root,'files'))).toEqual([a.id]);
    expect(await readFile(filePath(a,root),'utf8')).toBe('png');
    expect((await upload('png','other')).id).not.toBe(a.id);
  } finally { await rm(root,{recursive:true,force:true}); }
});
