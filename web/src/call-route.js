// localStorage is origin-scoped. Store no endpoints, tokens or call identifiers.
const key = 'secretary.call.route.v1';

export function savedRoute() {
  try {
    const route = JSON.parse(localStorage.getItem(key));
    if (typeof route?.id === 'string' && route.id && typeof route.voice === 'string' && route.voice)
      return route;
  } catch { /* Storage may be disabled in a WebView. */ }
  return {id:'', voice:''};
}

export function saveRoute(id, voice) {
  try {
    if (id) localStorage.setItem(key, JSON.stringify({id, voice}));
    else localStorage.removeItem(key);
    return true;
  } catch { return false; }
}

const order = ['openai/gpt-live-1', 'google/gemini-live-1', 'openai/gpt-realtime-mini'];
function rank(id) {
  const pos = order.findIndex(name => name === id || name.split('/')[1] === id);
  return pos < 0 ? order.length : pos;
}

export function directModels(list) {
  return list.filter(item => item?.id && item.available !== false && Array.isArray(item.voices) && item.voices.length)
    .sort((a, b) => rank(a.id) - rank(b.id));
}

export function supportsVoice(catalog, id, voice) {
  return catalog.some(item => item.id === id && item.voices.includes(voice));
}
