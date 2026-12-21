import { ordered } from './components/call-order.js';

// localStorage is origin-scoped. Store no endpoints, tokens or call identifiers.
export const nativeOnly = import.meta.env?.MODE === 'native-alpha';
const nativeRoute = {id:'openai/gpt-live-1', voice:'default'};
const key = 'secretary.call.route.v1';

export function savedRoute() {
  if (nativeOnly) return {...nativeRoute};
  try {
    const route = JSON.parse(localStorage.getItem(key));
    if (typeof route?.id === 'string' && route.id && typeof route.voice === 'string' && route.voice)
      return route;
  } catch { /* Storage may be disabled in a WebView. */ }
  return {id:'', voice:''};
}

export function saveRoute(id, voice) {
  if (nativeOnly) return id === nativeRoute.id && voice === nativeRoute.voice;
  try {
    if (id) localStorage.setItem(key, JSON.stringify({id, voice}));
    else localStorage.removeItem(key);
    return true;
  } catch { return false; }
}

export function directModels(list) {
  if (nativeOnly) list = list.filter(item => item?.id === nativeRoute.id);
  return ordered('direct', list.filter(item => item?.id && item.available !== false && Array.isArray(item.voices) && item.voices.length));
}

export function supportsVoice(catalog, id, voice) {
  return catalog.some(item => item.id === id && item.voices.includes(voice));
}
