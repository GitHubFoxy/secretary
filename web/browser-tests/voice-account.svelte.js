import {mount, unmount} from 'svelte';
import CallSettings from '../src/components/CallSettings.svelte';
import {savedRoute} from '../src/call-route.js';
import {realtimeTransport} from '../src/realtime-transport.js';
import '../src/app.css';

// Run in an isolated Chromium page with empty storage.
export async function checkVoiceAccount() {
  const pending = [], requests = [];
  const host = 'fixture';
  const secret = 'fixture-only-123';
  let active = false, hostConfigured = false;
  const realtime = realtimeTransport(async cmd => {
    requests.push(cmd.type);
    if (cmd.type === 'voiceAccount') return new Promise((resolve,reject) => pending.push({cmd,resolve,reject}));
    if (cmd.type === 'realtimeModels') return {models:hostConfigured ? [{id:'host',voices:['a']}] : active ? [{id:'native',voices:['a','b']}] : []};
    if (cmd.type === 'cascadeCatalog') return {
      asr:[{id:'host-asr'}], llm:[{id:'one'},{id:'two'}], tts:active ? [{id:'tts',voices:['c','d']}] : [],
    };
    throw Error('Unexpected request');
  });
  const props = $state({realtime, connected:true, callActive:false, routeHost:host});
  const screen = mount(CallSettings, {target:document.body, props});
  const frame = () => new Promise(requestAnimationFrame);
  const check = (ok,msg) => { if (!ok) throw Error(msg); };
  const button = name => [...document.querySelectorAll('button')].find(el => el.textContent.trim()===name);
  const click = async name => { const el=button(name); check(el && !el.disabled,name); el.click(); await frame(); };
  const field = () => document.querySelector('input[type=password]');
  const visible = text => document.body.innerText.includes(text);
  function take(action, revision) {
    check(pending.length === 1,'Один запрос');
    const req = pending.shift();
    check(req.cmd.action === action && req.cmd.revision === revision && req.cmd.id===1,action);
    check(req.cmd.key === (action==='connect'?secret:undefined),'Ключ только при подключении');
    return req;
  }
  async function answer(req,connected,revision) {
    active = connected;
    req.resolve({connected, revision, models:connected?['native']:[]});
    await frame();
    check([...document.querySelectorAll('div,section')].every(e=>e.scrollWidth<=e.clientWidth),'Ширина');
  }
  function select(label, value) {
    const el = [...document.querySelectorAll('label')].find(e=>e.textContent.includes(label)).querySelector('select');
    el.value=value;
    el.dispatchEvent(new Event('change',{bubbles:true}));
  }
  const original = window.confirm;
  try {
    await frame();
    await answer(take('status'),false,'a');
    check(visible('озвучка с голосом') && !visible('Выберите режим'), 'Неполный каталог');
    await click('Подключить OpenAI');
    field().value=secret;
    window.confirm=()=>false;
    await click('Подключить');
    check(!field().value && !pending.length,'Отмена');
    window.confirm=()=>true;
    const input=field();
    input.value=secret;
    button('Подключить').click();
    check(!input.value,'Очистка сразу');
    await answer(take('connect','a'),true,'b');
    await click('Native');
    select('Голос','b');
    await frame();
    await click('Cascade');
    select('Модель (LLM)','two');
    await frame();
    select('Голос','d');
    await frame();
    await click('Native');
    check(savedRoute(host).voice==='b','Сохранение Native');
    await click('Cascade');
    check(savedRoute(host).voice==='d' && savedRoute(host).id.llm==='two','Сохранение Cascade');
    await click('Обновить модели');
    await answer(take('refresh','b'),true,'c');
    await click('Сменить ключ');
    field().value=secret;
    props.callActive=true;
    await frame();
    check(!field() && !document.querySelector('button:enabled,select:enabled'),'Блокировка звонка');
    props.callActive=false;
    await frame();
    await click('Сменить ключ');
    field().value=secret;
    await click('Заменить ключ');
    take('connect','c').reject(Error(secret));
    await frame();
    check(!visible(secret) && !JSON.stringify([localStorage,sessionStorage]).includes(secret),'Секрет');
    await click('Проверить подключение');
    await answer(take('status'),true,'d');
    await click('Сменить ключ');
    field().value=secret;
    await click('Заменить ключ');
    const old=take('connect','d');
    props.connected=false;
    await frame();
    props.connected=true;
    await frame();
    await answer(take('status'),true,'e');
    old.resolve({connected:false,revision:'old',models:[]});
    await frame();
    check(!field() && visible('Ключ подключён'),'Реконнект');
    await click('Сменить ключ');
    field().value=secret;
    await click('Заменить ключ');
    await answer(take('connect','e'),true,'replaced');
    hostConfigured=true;
    window.confirm=()=>false;
    await click('Отключить');
    check(!pending.length, 'Отмена отключения');
    window.confirm=()=>true;
    await click('Отключить');
    await answer(take('disconnect','replaced'),false,'f');
    check(!button('Native').disabled && button('Cascade').disabled,'Независимая конфигурация Host');
    await click('Native');
    check(savedRoute(host).id==='host','Модель Host после отключения');
    check(requests.filter(t=>t==='realtimeModels').length===7 && requests.filter(t=>t==='cascadeCatalog').length===7,'Оба каталога обновлены');
    check(requests.every(t=>['voiceAccount','realtimeModels','cascadeCatalog'].includes(t)), 'Без запуска и прослушивания');
  } finally { window.confirm=original; await unmount(screen); }
}
