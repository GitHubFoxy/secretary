import {test, expect} from 'bun:test';
import {directModels, supportsVoice, savedRoute, saveRoute} from './call-route.js';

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
    expect(saveRoute('m','a')).toBe(true);
    expect(savedRoute()).toEqual({id:'m',voice:'a'});
    saveRoute('', '');
    expect(savedRoute().id).toBe('');
    delete globalThis.localStorage;
    expect(saveRoute('m','a')).toBe(false);
  } finally {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else delete globalThis.localStorage;
  }
});
