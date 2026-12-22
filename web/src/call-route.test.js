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
