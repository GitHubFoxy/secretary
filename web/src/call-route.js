import { storageKey } from './host-storage.js';
import { ordered } from './components/call-order.js';

// localStorage is origin-scoped. Store no endpoints, tokens or call identifiers.
export const nativeOnly = import.meta.env?.MODE === 'native-alpha';
const nativeRoute = {id:'openai/gpt-live-1', voice:'default'};

function parseRoute(value) {
  const {id, voice} = value ?? {};
  if (typeof voice !== 'string' || !voice) return;
  if (typeof id === 'string' && id) return {id, voice};
  if (id?.mode === 'cascade' && [id.asr,id.llm,id.tts].every(v => typeof v === 'string' && v))
    return {id:{mode:'cascade', asr:id.asr, llm:id.llm, tts:id.tts}, voice};
}

export function savedRoute(host) {
  if (nativeOnly) return {...nativeRoute};
  const key = storageKey('secretary.call.route.v1', host);
  if (!key) return {id:'', voice:''};
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    const route = parseRoute(stored);
    if (route) {
      const other = parseRoute(stored.other);
      if (other && typeof other.id !== typeof route.id) route.other = other;
      const alternate = parseRoute(stored.alternate);
      if (alternate && typeof alternate.id === 'string' &&
          isChat(alternate.id) !== isChat(typeof route.id === 'string' ? route.id : route.other?.id))
        route.alternate = alternate;
      return route;
    }
  } catch { /* Storage may be disabled in a WebView. */ }
  return {id:'', voice:''};
}

export function saveRoute(route, host) {
  if (nativeOnly) return route.id === nativeRoute.id && route.voice === nativeRoute.voice;
  const key = storageKey('secretary.call.route.v1', host);
  if (!key) return false;
  try {
    if (route.id) localStorage.setItem(key, JSON.stringify(route));
    else localStorage.removeItem(key);
    return true;
  } catch { return false; }
}

export function directModels(list) {
  if (nativeOnly) list = list.filter(item => item?.id === nativeRoute.id);
  return byProvider('direct', list.filter(item => item?.id && item.available !== false && Array.isArray(item.voices) && item.voices.length));
}

export function supportsVoice(catalog, id, voice) {
  return catalog.some(item => item.id === id && item.voices.includes(voice));
}

export function cascadeModels({asr, llm, tts}) {
  const available = (kind, list) => byProvider(kind, list.filter(item => item?.id && item.available !== false));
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

export const providers = {livekit:'LiveKit Inference', groq:'Groq', openai:'OpenAI API', host:'Host', vercel:'Vercel', pag:'PAG'};
const accountPrefix = /^voice-(livekit|groq|openai)\/[a-f0-9-]{36}\//i;

export function isChat(id) {
  return typeof id === 'string' && (id === 'secretary-local' || id.startsWith('secretary-chat/'));
}

export function selectRoute(route, id, voice) {
  const previous = route.id && {id:route.id,voice:route.voice};
  const direct = typeof route.id === 'string' ? previous : route.other;
  const other = typeof id === typeof route.id ? route.other : previous;
  const alternate = typeof id === 'string' && direct && isChat(id) !== isChat(direct.id)
    ? direct : route.alternate;
  return {id,voice,other,alternate};
}

export function billingSource(id) {
  if (isChat(id)) id = id.replace(/^secretary-chat\//, '');
  if (id?.startsWith?.('voice-pag/')) return 'pag';
  if (vercelNames.has(id)) return 'vercel';
  return accountPrefix.exec(id)?.[1].toLowerCase() ?? 'host';
}

const vercelNames = new Map([
  ['voice-vercel/openai/gpt-live-1', 'GPT-Live'],
  ['voice-vercel/google/gemini-live-1', 'Gemini Live'],
  ['voice-vercel/openai/gpt-realtime-mini', 'Realtime Mini'],
]);

export function callName({id,name,provider}) {
  if (provider === 'vercel' && vercelNames.has(id)) return vercelNames.get(id);
  return (name || id).replace(accountPrefix, '');
}

export function callLabel(item) {
  return providers[billingSource(item.id)] + ' · ' + callName(item);
}

function byProvider(kind, list) {
  const sources = Object.keys(providers);
  const rank = item => kind === 'direct' && item.provider === 'vercel' && item.id === 'voice-vercel/openai/gpt-live-1'
    ? -1 : sources.indexOf(billingSource(item.id));
  return ordered(kind, list).sort((a,b) => rank(a) - rank(b));
}
