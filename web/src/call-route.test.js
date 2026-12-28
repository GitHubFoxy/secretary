import {test, expect} from 'bun:test';
import {cascadeModels, supportsRoute, directModels, supportsVoice, savedRoute, saveRoute} from './call-route.js';

test('only offered routes with the exact selected voice can resume', () => {
  const list = ['other','gpt-realtime-mini','google/gemini-live-1','openai/gpt-live-1'].map(id => ({id, voices:['a']}));
  const models = directModels([...list, {id:'gone', voices:['a'], available:false}, {id:'empty', voices:[]}]);
  expect(models).toEqual(list.toReversed());
  expect(supportsVoice(models, 'other', 'a')).toBe(true);
  expect(supportsVoice(models, 'gone', 'a')).toBe(false);
  expect(supportsVoice(models, 'other', 'b')).toBe(false);
});

test('direct choice persists until explicit cascade selection, storage errors are nonfatal', () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let value = 'broken';
  try {
    Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:{
      getItem:() => value, setItem:(_, v) => value = v, removeItem:() => value = null,
    }});
    expect(savedRoute().id).toBe('');
    expect(saveRoute({id:'m',voice:'a'})).toBe(true);
    expect(savedRoute()).toEqual({id:'m',voice:'a'});
    const id = {mode:'cascade',asr:'a',llm:'l',tts:'t'};
    const route = {id,voice:'v',other:savedRoute()};
    expect(saveRoute(route)).toBe(true);
    expect(savedRoute()).toEqual(route);
    value = JSON.stringify({...route, other:{id,voice:'wrong'}});
    expect(savedRoute()).toEqual({id,voice:'v'});
    value = JSON.stringify({...route, other:{id:'m'}});
    expect(savedRoute()).toEqual({id,voice:'v'});
    saveRoute({id:'',voice:''});
    expect(savedRoute()).toEqual({id:'',voice:''});
    delete globalThis.localStorage;
    expect(saveRoute({id:'m',voice:'a'})).toBe(false);
  } finally {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else delete globalThis.localStorage;
  }
});

test('Cascade never substitutes an unavailable component or a voice from another engine', () => {
  const cascade = cascadeModels({
    asr:[{id:'a'}], llm:[{id:'l'}, {id:'gone',available:false}],
    tts:[{id:'t', voices:['v']}, {id:'other',voices:['b']}],
  });
  const model = {mode:'cascade',asr:'a',llm:'l',tts:'t'};
  const valid = (changes, voice = 'v') => supportsRoute({cascade}, {...model,...changes}, voice);
  expect(valid({})).toBe(true);
  for (const key of ['asr','llm','tts']) expect(valid({[key]:'gone'})).toBe(false);
  expect(valid({},'b')).toBe(false);
});

test('на одном origin каждый Hosted Host видит только свой маршрут, включая повторный вход', () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map();
  try {
    Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:{
      getItem:key => data.get(key), setItem:(key, v) => data.set(key, v), removeItem:key => data.delete(key),
    }});
    const a = {id:'direct', voice:'cedar'};
    const b = {id:{mode:'cascade',asr:'a',llm:'l',tts:'t'}, voice:'b'};
    saveRoute(a);
    expect(savedRoute('A').id).toBe('');
    expect(saveRoute(a, 'A')).toBe(true);
    expect(savedRoute('B').id).toBe('');
    expect(saveRoute(b, 'B')).toBe(true);
    expect(savedRoute('A')).toEqual(a);
    expect(savedRoute('B')).toEqual(b);
    expect(savedRoute(null).id).toBe('');
    expect(saveRoute(a, null)).toBe(false);
    saveRoute({id:'',voice:''}, 'A');
    expect(savedRoute('A').id).toBe('');
    expect(savedRoute('B')).toEqual(b);
    expect(savedRoute()).toEqual(a);
  } finally {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else delete globalThis.localStorage;
  }
});

test('same model on Host and a separate OpenAI account shows the billing source first',async()=>{
  const {callLabel}=await import('./call-route.js');
  for(const name of ['gpt-realtime','gpt-4.1-2025-04-14']){
    expect(callLabel({id:name,name})).toBe('Host · '+name);
    expect(callLabel({id:'voice-openai/'+crypto.randomUUID()+'/'+name,name})).toBe('OpenAI API · '+name);
  }
});

test('voice providers keep distinct routes, hide account IDs and prefer LiveKit', async () => {
  const {callLabel,directModels,cascadeModels} = await import('./call-route.js');
  const account = crypto.randomUUID();
  const ids = ['shared', ...['openai','groq','livekit'].map(p => 'voice-'+p+'/'+account+'/shared')];
  const options = ids.map(id=>({id,voices:['a']}));
  const labels = ['LiveKit Inference · shared','Groq · shared','OpenAI API · shared','Host · shared'];
  expect(directModels(options).map(callLabel)).toEqual(labels);
  for (const list of Object.values(cascadeModels({asr:options,llm:options,tts:options}))) {
    expect(list.map(callLabel)).toEqual(labels);
    expect(list.map(m=>m.id)).toEqual([...ids].reverse());
  }
});

test('только доступный GPT-Live через Vercel получает приоритет перед личным подключением', async()=>{
  const {callLabel}=await import('./call-route.js');
  const id='openai/gpt-live-1';
  const live={id:'voice-vercel/'+id,name:id,provider:'vercel',voices:['default']};
  const paid={id:'voice-openai/'+crypto.randomUUID()+'/'+id,name:id,voices:['echo']};
  expect(directModels([paid,live])).toEqual([live,paid]);
  expect(callLabel(live)).toBe('Vercel · GPT-Live');
  expect(callLabel(paid)).toBe('OpenAI API · '+id);
  for (const change of [{available:false},{voices:[]},{provider:'host'},{id:'google/gemini-live-1'}])
    expect(directModels([{...live,...change},paid])[0]).toBe(paid);
});
