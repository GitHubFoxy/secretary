import { ordered } from './components/call-order.js';

// localStorage is origin-scoped. Store no endpoints, tokens or call identifiers.
export const nativeOnly = import.meta.env?.MODE === 'native-alpha';
const nativeRoute = {id:'openai/gpt-live-1', voice:'default'};
// The old origin-wide preference belongs only to standalone installations.
// Hosted must wait for hello and never import a preference of unknown ownership.
function routeKey(host) {
  const key = 'secretary.call.route.v1';
  return host === undefined ? key : host ? key + ':' + host : null;
}

function parseRoute(value) {
  const {id, voice} = value ?? {};
  if (typeof voice !== 'string' || !voice) return;
  if (typeof id === 'string' && id) return {id, voice};
  if (id?.mode === 'cascade' && [id.asr,id.llm,id.tts].every(v => typeof v === 'string' && v))
    return {id:{mode:'cascade', asr:id.asr, llm:id.llm, tts:id.tts}, voice};
}

export function savedRoute(host) {
  if (nativeOnly) return {...nativeRoute};
  const key = routeKey(host);
  if (!key) return {id:'', voice:''};
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    const route = parseRoute(stored);
    if (route) {
      const other = parseRoute(stored.other);
      if (other && typeof other.id !== typeof route.id) route.other = other;
      return route;
    }
  } catch { /* Storage may be disabled in a WebView. */ }
  return {id:'', voice:''};
}

export function saveRoute(route, host) {
  if (nativeOnly) return route.id === nativeRoute.id && route.voice === nativeRoute.voice;
  const key = routeKey(host);
  if (!key) return false;
  try {
    if (route.id) localStorage.setItem(key, JSON.stringify(route));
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

export function cascadeModels({asr, llm, tts}) {
  const available = (kind, list) => ordered(kind, list.filter(item => item?.id && item.available !== false));
  return {
    asr:available('asr', asr),
    llm:available('llm', llm),
    tts:available('tts', tts).filter(item => Array.isArray(item.voices) && item.voices.length),
  };
}

export function supportsRoute({direct, cascade}, id, voice) {
  if (typeof id === 'string') return supportsVoice(direct, id, voice);
  return !nativeOnly && id.mode === 'cascade' &&
    cascade.asr.some(item => item.id === id.asr) &&
    cascade.llm.some(item => item.id === id.llm) &&
    supportsVoice(cascade.tts, id.tts, voice);
}
