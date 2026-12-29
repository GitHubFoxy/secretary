import { test, expect } from 'bun:test';
import { get } from 'svelte/store';
import { createDownloads } from './downloads.js';

const file = {id:'a', name:'Фото #1.apk', size:3};
const headers = {'Content-Disposition':'attachment'};
test('отмена прерывает только выбранную передачу и освобождает её файл, повтор сохраняет оригинал', async () => {
  const calls = [], discarded = [], saved = [];
  const downloads = createDownloads((url, options) => {
    const body = new ReadableStream({start(controller) { calls.push({url, options, controller}); }});
    return new Response(body, {headers});
  }, {
    begin:async ({name}) => ({id:name}),
    write:async () => {},
    abort:async ({id}) => discarded.push(id),
    finish:async ({id}) => saved.push(id),
  });
  const a = downloads.start(file), b = downloads.start({...file, id:'b', name:'b.pdf'});
  await Bun.sleep(0);
  expect(calls[0].url).toBe('/files/a/' + encodeURIComponent(file.name) + '?download');
  expect(calls[0].options.redirect).toBe('error');
  downloads.cancel(file.id);
  await a;
  expect(calls[0].options.signal.aborted).toBe(true);
  expect(calls[1].options.signal.aborted).toBe(false);
  expect(discarded).toEqual([file.name]);
  expect(get(downloads).map(row => row.id)).toEqual(['b']);
  const retry = downloads.start(file);
  for (const {controller} of calls.slice(1)) {
    controller.enqueue(new Uint8Array(3));
    controller.close();
  }
  await Promise.all([b,retry]);
  expect(saved.sort()).toEqual(['b.pdf',file.name]);
  expect(get(downloads)).toEqual([]);
});

test('авторизация, HTML вместо файла, обрыв и превышение размера не дают готового файла', async () => {
  for (const response of [new Response('bad',{status:401,headers}), new Response('bad'),
    new Response('x',{headers}), new Response('long',{headers})]) {
    const downloads = createDownloads(() => response);
    await downloads.start(file);
    expect(get(downloads)[0].status).toBe('failed');
  }
});

test('старое приложение оставляет системную ссылку, новая запись публикуется только после всех порций', async () => {
  expect(createDownloads(null, {}, null, ['list','open']).legacy).toBe(true);
  const bytes = 300000, writes = [], saving = Promise.withResolvers(), publish = Promise.withResolvers();
  const native = {
    begin:async () => ({id:'temporary'}),
    write:async ({data}) => writes.push(atob(data).length),
    finish:async () => { saving.resolve(); await publish.promise; },
    abort:async () => { throw Error('unexpected abort'); },
  };
  const downloads = createDownloads(() => new Response(new Uint8Array(bytes), {headers}), native, null, Object.keys(native));
  expect(downloads.legacy).toBe(false);
  const task = downloads.start({...file, size:bytes});
  await saving.promise;
  expect(writes.reduce((sum,n) => sum + n, 0)).toBe(bytes);
  expect(Math.max(...writes)).toBeLessThanOrEqual(128 * 1024);
  expect(get(downloads)[0].status).toBe('saving');
  publish.resolve();
  await task;
  expect(get(downloads)).toEqual([]);
});

test('без сохранения на диск большие файлы и небезопасные пути отклоняются до запроса', async () => {
  let calls = 0;
  const downloads = createDownloads(() => { calls++; });
  for (const change of [{size:200 * 1024 * 1024}, {name:'../test'}, {id:'../test'}]) {
    await downloads.start({...file, ...change});
    expect(get(downloads)[0].status).toBe('failed');
  }
  expect(calls).toBe(0);
});
