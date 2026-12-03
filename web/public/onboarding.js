const loopback = new Set(['localhost', '127.0.0.1']);

export function normalizeHost(value) {
  let url;
  try { url = new URL(String(value ?? '').trim()); }
  catch { throw new Error('Введите адрес Host, например https://host.tailnet.ts.net'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname)))
    throw new Error('Host должен открываться по HTTPS.');
  if (!url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Введите только адрес Host, без пути и параметров.');
  return url.origin;
}

export async function testHost(host, fetchImpl = fetch) {
  const origin = normalizeHost(host);
  let response;
  const signal = AbortSignal.timeout(10000);
  try {
    response = await fetchImpl(`${origin}/health`, { cache: 'no-store', credentials: 'omit', redirect: 'error', signal, headers: { Accept: 'application/json' } });
  } catch {
    if (signal.aborted) throw new Error('Host не ответил вовремя. Проверьте адрес и сеть и попробуйте снова.');
    throw new Error('Host не отвечает. Проверьте адрес и сеть.');
  }
  if (!response.ok) throw new Error(`Host ответил ${response.status}. Проверьте адрес.`);
  let data;
  try { data = await response.json(); } catch { throw new Error('Host ответил не как Secretary.'); }
  if (data?.app !== 'secretary') throw new Error('Это не Host Secretary.');
  return origin;
}

export async function pairDevice(code, fetchImpl = fetch) {
  const form = new FormData();
  form.set('code', String(code ?? '').trim());
  const response = await fetchImpl('/pair', {
    method: 'POST',
    body: form,
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  if (response.ok) return;
  if (response.status === 401) throw new Error('Неверный или просроченный код. Проверьте код в терминале Host.');
  throw new Error(`Не удалось подключиться: Host ответил ${response.status}.`);
}

export async function saveOwnerName(name, fetchImpl = fetch) {
  const value = String(name ?? '').trim();
  if (!value) return;
  const response = await fetchImpl('/settings/owner', {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: value }),
  });
  if (!response.ok) throw new Error(`Не удалось сохранить имя: ${await response.text()}`);
}

export async function claimHosted(code, fetchImpl = fetch, onState = () => {}) {
  const response = await fetchImpl('/hosted/claim', { method: 'POST', credentials: 'include', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ code: String(code ?? '').trim() }) });
  if (!response.ok) throw new Error(response.status === 401 ? 'Неверный или просроченный код приглашения.' : `Не удалось создать Hosted: ${response.status}.`);
  let data;
  try { data = await response.json(); } catch { throw new Error('Gateway вернул неверный ответ.'); }
  if (!['provisioning', 'ready', 'expired', 'failed'].includes(data?.state)) throw new Error('Gateway вернул неверный статус.');
  onState(data.state);
}

export async function hostedStatus(fetchImpl = fetch) {
  const response = await fetchImpl('/hosted/status', { credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' } });
  let data;
  try { data = await response.json(); } catch { throw new Error('Gateway вернул неверный ответ.'); }
  if (response.status === 401 && data?.state === 'unauthenticated') return data.state;
  if (!response.ok) throw new Error(`Не удалось проверить создание Hosted: ${response.status}.`);
  if (!['provisioning', 'ready', 'expired', 'failed'].includes(data?.state)) throw new Error('Gateway вернул неверный статус.');
  return data.state;
}

export async function waitForHosted(fetchImpl = fetch, onState = () => {}) {
  let state = await hostedStatus(fetchImpl);
  while (state === 'provisioning') {
    onState(state);
    await new Promise(resolve => setTimeout(resolve, 1500));
    state = await hostedStatus(fetchImpl);
  }
  onState(state);
  return state;
}
