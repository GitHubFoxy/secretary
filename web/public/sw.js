const cacheName = 'secretary-shell';
const hosted = self.location.search === '?hosted';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const assetPath = /^\/assets\/[\w.-]+-[\w-]{8}\.(js|css)$/;

async function download(path, types) {
  const response = await fetch(path, {cache:'no-store', redirect:'error'});
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (response.status !== 200 || response.redirected || !types.includes(type)) throw new Error('Unexpected response');
  return response;
}

async function verify(response, expected) {
  const bytes = await response.clone().arrayBuffer();
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  if (hex !== expected) throw new Error('Build integrity mismatch');
}

function preparedKey(path, version, client) {
  return path + '?update=' + version + '&client=' + client;
}

async function updateShell(requested, client, current) {
  const path = client ? new URL(client.url).pathname : '/';
  const manifest = await download('/build-version.json', ['application/json']);
  const {version, assets, htmlSha256} = await manifest.json();
  if (!uuid.test(version) || (requested !== undefined && requested !== version) || !Array.isArray(assets) || !assets.length)
    throw new Error('Unexpected build');

  if (current && (await current.text()).includes(`<meta name="secretary-build" content="${version}">`)) return;

  const response = await download(path, ['text/html']);
  await verify(response, htmlSha256);
  const html = await response.clone().text();
  const paths = new Set(assets.map(asset => asset.path));
  if (!html.includes('id="app"') || !html.includes(`<meta name="secretary-build" content="${version}">`) ||
      paths.size !== assets.length || assets.some(({path}) => typeof path !== 'string' || !assetPath.test(path)))
    throw new Error('Invalid shell');
  for (const [, path] of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
    if (!paths.has(path)) throw new Error('Missing asset');
  }

  const files = await Promise.all(assets.map(async ({path, sha256}) => {
    const file = await download(path, path.endsWith('.css') ? ['text/css'] : ['text/javascript', 'application/javascript']);
    await verify(file, sha256);
    return [path, file];
  }));
  const cache = await caches.open(cacheName);
  await Promise.all(files.map(([path, file]) => cache.put(path, file)));
  if (client) return cache.put(preparedKey(path, version, client.id), response);
  // Another tab can publish a newer shell before the requesting tab navigates.
  await cache.put('/?update=' + version, response.clone());
  await cache.put('/', response);
}

// The hosted root can be the Gateway setup page. Verify the chat document on demand.
self.addEventListener('install', event => {
  event.waitUntil(hosted ? self.skipWaiting() : updateShell().then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  const port = event.ports[0];
  if (event.data?.type !== 'prepareUpdate' || !port) return;
  const {version} = event.data;
  if (typeof version !== 'string' || !uuid.test(version)) return port.postMessage({ready:false});
  event.waitUntil(updateShell(version, hosted ? event.source : null).then(
    () => port.postMessage(hosted ? {ready:true, version, hosted:true} : {ready:true, version}),
    () => port.postMessage({ready:false}),
  ));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // The Host serves these documents directly. Never replace them with the chat shell.
  if (event.request.mode === 'navigate' && !url.searchParams.has('login') && !url.pathname.startsWith('/files/') && !url.pathname.startsWith('/movie-picker/')) {
    event.respondWith(caches.open(cacheName).then(async cache => {
      const update = url.searchParams.get('update');
      if (hosted) {
        // Only the tab that prepared this navigation may bypass the Gateway once.
        if (uuid.test(update) && event.clientId) {
          const key = preparedKey(url.pathname, update, event.clientId);
          const prepared = await cache.match(key);
          if (prepared && await cache.delete(key)) return prepared;
        }
        return fetch(event.request);
      }
      // A focused composer can defer the tab's automatic update indefinitely.
      // Refresh on explicit reload, keeping the last verified shell available offline.
      if (update === '') await updateShell().catch(() => {});
      else if (update === null && ['reload', 'no-cache'].includes(event.request.cache)) {
        await updateShell(undefined, null, await cache.match('/')).catch(() => {});
      }
      if (uuid.test(update)) return (await cache.match('/?update=' + update)) || (await cache.match('/')) || Response.error();
      return (await cache.match('/')) || fetch(event.request);
    }));
  } else if (assetPath.test(url.pathname) && !url.search) {
    event.respondWith(caches.open(cacheName).then(async cache => {
      return (await cache.match(event.request)) || fetch(event.request);
    }));
  }
});
