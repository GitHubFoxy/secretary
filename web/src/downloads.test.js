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
