import { afterEach, expect, test } from 'bun:test';
import { createApps } from './apps.js';

const temporary = { id: 'a', name: 'Календарь', url: 'https://example.org/a', pinned: false, expires_at: '2030-01-01T00:00:00Z' };
const pinned = { ...temporary, pinned: true, expires_at: null };
const other = { ...temporary, id: 'b' };
const original = globalThis.document;
let unsubscribe;

function observe(request) {
  globalThis.document = new EventTarget();
  const apps = createApps(request);
  let state;
  unsubscribe = apps.subscribe(value => { state = value; });
  return { apps, current: () => state };
}

afterEach(() => {
  unsubscribe();
  if (original === undefined) delete globalThis.document;
  else globalThis.document = original;
});

test('закрепление и открепление обновляют карточку ответом Host, сохраняя остальные приложения', async () => {
  const calls = [];
  const { apps, current } = observe((url, options) => {
    if (url === '/apps') return Response.json([temporary, other]);
    calls.push([url, options]);
    return Response.json(url.endsWith('/pin') ? pinned : temporary);
  });
  await apps.refresh();
  await apps.setPinned('a', true);
  expect(current().items).toEqual([pinned, other]);
  await apps.setPinned('a', false);
  expect(current().items).toEqual([temporary, other]);
  const post = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
  expect(calls).toEqual([['/apps/a/pin', post], ['/apps/a/unpin', post]]);
});

test('только 404 удаляет исчезнувшее приложение из списка', async () => {
  let status = 500;
  const { apps, current } = observe(url => url === '/apps'
    ? Response.json([pinned, other]) : new Response(null, { status }));
  await apps.refresh();
  await expect(apps.setPinned('a', false)).rejects.toThrow();
  expect(current().items).toEqual([pinned, other]);
  status = 404;
  expect(await apps.setPinned('a', false)).toBeNull();
  expect(current().items).toEqual([other]);
});

test('запоздавший список не отменяет закрепление, следующее обновление учитывает изменения агента', async () => {
  let list = () => Response.json([temporary]);
  const { apps, current } = observe(url => url === '/apps' ? list() : Response.json(pinned));
  await apps.refresh();
  const pending = Promise.withResolvers();
  list = () => pending.promise;
  const stale = apps.refresh();
  await apps.setPinned('a', true);
  pending.resolve(Response.json([temporary]));
  await stale;
  expect(current().items).toEqual([pinned]);
  list = () => Response.json([{ ...pinned, name: 'Планер' }]);
  await apps.refresh();
  expect(current().items[0].name).toBe('Планер');
});

test('ошибка загрузки отличается от пустого списка и допускает повторную проверку', async () => {
  let offline = true;
  const { apps, current } = observe(() => {
    if (offline) throw new TypeError('offline');
    return Response.json([]);
  });
  await apps.refresh();
  expect(current().error).toBe(true);
  offline = false;
  await apps.refresh();
  expect(current()).toEqual({ items: [], error: false });
});
test('сбой сети сохраняет каталог, отказ в доступе очищает его', async () => {
  let status = 200;
  const { apps, current } = observe(() => Response.json([pinned], { status }));
  await apps.refresh();
  status = 503;
  await apps.refresh();
  expect(current().items).toEqual([pinned]);
  for (const code of [401, 403, 409]) {
    status = 200;
    await apps.refresh();
    status = code;
    await apps.refresh();
    expect(current()).toEqual({ items: [], error: true });
  }
});
