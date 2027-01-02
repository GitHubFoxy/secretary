import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';

const sw = await Bun.file(new URL('../public/sw.js', import.meta.url)).text();
const sha256 = value => createHash('sha256').update(value).digest('hex');
const script = '/assets/index-Abcd1234.js';
const css = '/assets/index-Abcd1234.css';
const worker = '/assets/prepare-image-worker-Abcd1234.js';

function setup(search = '') {
  const handlers = {};
  const origin = 'https://test.invalid';
  const network = new Map();
  const cached = new Map([['/', new Response('old')], ['/assets/old-12345678.js', new Response('old js')]]);
  const requests = [];
  const cache = {
    match: async key => cached.get(typeof key === 'string' ? key : new URL(key.url).pathname)?.clone(),
    put: async (key, response) => cached.set(key, response),
  };
  const fetch = async path => {
    requests.push(path);
    const [body, type] = network.get(typeof path === 'string' ? path : new URL(path.url).pathname);
    return new Response(body, {headers:{'Content-Type':type}});
  };
  new Function('self', 'caches', 'fetch', sw)(
    {location:{origin, search}, addEventListener(type, handler) { handlers[type] = handler; }},
    {async open(name) { expect(name).toBe('secretary-shell'); return cache; }}, fetch,
  );
  function publish(version = randomUUID()) {
    const html = `<meta name="secretary-build" content="${version}"><div id="app"></div><script src="${script}"></script><link href="${css}">`;
    network.set('/', [html, 'text/html']);
    network.set(script, ['app', 'text/javascript;charset=utf-8']);
    network.set(css, ['style', 'text/css']);
    network.set(worker, ['worker', 'application/javascript']);
    const assets = [script, css, worker].map(path => ({path, sha256:sha256(network.get(path)[0])}));
    network.set('/build-version.json', [JSON.stringify({version, assets, htmlSha256:sha256(html)}), 'application/json']);
    return version;
  }
  async function prepare(version) {
    const replies = [];
    let done;
    handlers.message({data:{type:'prepareUpdate', version}, ports:[{postMessage:value => replies.push(value)}], waitUntil:p => done = p});
    await done;
    return replies;
  }
  async function read(path, mode = 'navigate', policy = 'default') {
    let result;
    handlers.fetch({request:{method:'GET', url:origin + path, mode, cache:policy}, respondWith:p => result = p});
    return (await result)?.text();
  }
  return {network, cached, requests, cache, publish, prepare, read};
}

test('prepared navigation stays offline across publications and retains old assets', async () => {
  const {publish, prepare, network, requests, read} = setup();
  const version = publish();
  expect(await prepare(version)).toEqual([{ready:true, version}]);
  const next = publish();
  expect(await read('/?update=')).toContain(next);
  network.clear();
  requests.length = 0;
  expect(await read('/chat?update=' + version)).toContain(version);
  expect(await read('/')).toContain(next);
  expect(await read(worker, 'cors')).toBe('worker');
  expect(await read('/assets/old-12345678.js', 'cors')).toBe('old js');
  expect(requests).toEqual([]);
  for (const path of ['/?login', '/files/a', '/movie-picker/a']) expect(await read(path)).toBeUndefined();
});

test('failed preparation leaves the previous shell active', async () => {
  for (const fail of [
    ({publish}) => publish(),
    ({network}) => network.set('/', ['login', 'text/html']),
    ({network}) => {
      const manifest = JSON.parse(network.get('/build-version.json')[0]);
      const page = network.get('/');
      page[0] = page[0].replace(manifest.version, randomUUID());
      manifest.htmlSha256 = sha256(page[0]);
      network.get('/build-version.json')[0] = JSON.stringify(manifest);
    },
    ({network}) => network.set(worker, ['corrupt', 'text/javascript']),
    ({network}) => network.set(css, ['style', 'text/html']),
    ({network}) => network.delete(worker),
    ({cache}) => { cache.put = async () => { throw new Error('quota'); }; },
  ]) {
    const app = setup();
    const version = app.publish();
    fail(app);
    expect(await app.prepare(version)).toEqual([{ready:false}]);
    expect([...app.cached.keys()]).toEqual(['/', '/assets/old-12345678.js']);
    expect(await app.read('/')).toBe('old');
  }
});

test('hosted проверяет сессию на сервере даже при наличии кэша', async () => {
  const {network, read} = setup('?hosted');
  network.set('/', ['login', 'text/html']);
  expect(await read('/')).toBe('login');
  expect(await read('/?update=' + randomUUID())).toBe('login');
});

test('перезагрузка обновляет старую ленту, даже если вкладка не подготовила переход', async () => {
  const {publish, prepare, requests, network, read} = setup();
  const old = publish();
  await prepare(old);
  const next = publish();
  expect(await read('/?session=1', 'navigate', 'reload')).toContain(next);
  requests.length = 0;
  expect(await read('/', 'navigate', 'no-cache')).toContain(next);
  expect(requests).toEqual(['/build-version.json']);

  publish();
  network.set(script, ['broken', 'text/javascript']);
  expect(await read('/', 'navigate', 'no-cache')).toContain(next);
  network.clear();
  expect(await read('/', 'navigate', 'reload')).toContain(next);
  expect(await read('/?update=' + old, 'navigate', 'reload')).toContain(old);
});
