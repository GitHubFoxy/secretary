import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { compile } from 'svelte/compiler';

const bundle = await Bun.build({
  entrypoints: [import.meta.path],
  target: 'browser', format: 'iife',
  plugins: [{ name: 'svelte', setup(build) {
    build.onLoad({filter: /machine-setup\.test\.js$/}, () => ({loader: "js", contents: `
      import { mount, flushSync } from "svelte";
      import Nodes from "./Nodes.svelte";
      import SettingsPanel from "./SettingsPanel.svelte";
      window.render = (props) => flushSync(() => mount(props.session ? SettingsPanel : Nodes, {target: document.body, props, context:new Map([["hostFetch", window.fetch]])}));
    `}));
    build.onLoad({filter: /\.svelte$/}, async ({path}) => {
      const {js} = compile(await Bun.file(path).text(), {filename: path});
      return {loader: 'js', contents: js.code};
    });
  }}],
});
const script = await bundle.outputs[0].text();

function page(props, fetch) {
  const {window} = new JSDOM('', {url: 'https://host.test'});
  window.fetch = fetch;
  // У каждого экземпляра свой DOM и fetch, глобальные переменные других тестов не меняются.
  new Function('window', 'with (window) { ' + script + ' }')(window);
  window.render({connected: true, ...props});
  return window.document.body;
}

const node = {id: 'lab', name: 'Lab', online: true, harnesses: []};
const thread = {session: {harness: 'claude', model: 'opus'}, initialNodeId: node.id};

test('подключённой машине без CLI нужна настройка, отключённой — запуск', () => {
  expect(page({nodes: [node]}).textContent).toContain('PATH');
  expect(page({nodes: [{...node, online: false}]}).textContent).toContain('node-agent.ts run');
  expect(page({...thread, nodes: [node]}).textContent).toContain('PATH');
});

for (const status of [200, 500]) {
  test(`после ответа ${status} без моделей можно ввести ID или повторить загрузку`, async () => {
    const replies = [Response.json([], {status}), Response.json([{id: 'demo', supportedReasoningEfforts: []}])];
    const body = page({...thread, nodes: [{...node, harnesses: ['claude']}]}, async () => replies.shift());
    await new Promise(setImmediate);
    const alert = body.querySelector('[role="alert"]');
    expect(alert.textContent).toContain(status === 200 ? 'пустой список' : 'Не удалось получить');
    expect(alert.textContent).toContain('ID модели');
    const folder = body.querySelector('input[placeholder="Абсолютный путь"]');
    expect(folder.closest('label').textContent).toContain('при запуске');
    const create = [...body.querySelectorAll('button')].find(button => button.textContent === 'Создать тред');
    function enter(input, value) {
      input.value = value;
      input.dispatchEvent(new body.ownerDocument.defaultView.Event('input', {bubbles: true}));
    }
    enter(folder, '/project');
    const manual = body.querySelector('input#picker-model');
    enter(manual, '');
    await new Promise(setImmediate);
    expect(create.disabled).toBe(true);
    enter(manual, 'demo');
    await new Promise(setImmediate);
    expect(create.disabled).toBe(false);
    const retry = body.querySelector('[role="alert"] button');
    expect(retry).toBeTruthy();
    retry.click();
    await new Promise(setImmediate);
    expect(body.querySelector('select#picker-model').value).toBe('demo');
    expect(body.querySelector('[role="alert"]')).toBeNull();
    expect(folder.value).toBe('/project');
    expect(create.disabled).toBe(false);
  });
}

test('мастер Mac переходит к записи экрана только после выдачи первого разрешения', async()=>{
  const actions=[];
  const mac={...node,platform:'darwin',macSession:'s'};
  const body=page({nodes:[mac],request:async cmd=>{
    actions.push(cmd.action);
    return {accessibility:actions.length>1,screen:actions.length>2};
  }});
  const button=text=>[...body.querySelectorAll('button')].find(b=>b.textContent===text);
  button('Дать все разрешения').click();
  await Bun.sleep(10);
  button('Проверить разрешения').click();
  await Bun.sleep(20);
  expect(actions).toEqual(['next','check','next']);
  expect(body.textContent).toContain('Оба разрешения подтверждены');
  expect(page({nodes:[node]}).textContent).not.toContain('Дать все разрешения');
});

test('остановка мастера отменяет свой запрос и игнорирует поздний ответ', async()=>{
  const calls=[];
  const gate=Promise.withResolvers();
  const body=page({nodes:[{...node,platform:'darwin',macSession:'s'}],request:async cmd=>{
    calls.push(cmd);
    if(cmd.type==='macPermissions') return gate.promise;
  }});
  const button=text=>[...body.querySelectorAll('button')].find(b=>b.textContent===text);
  expect(body.textContent).toContain('всего Terminal или Bun');
  button('Дать все разрешения').click();
  await new Promise(setImmediate);
  button('Остановить мастер').click();
  gate.resolve({screen:true,accessibility:true});
  await new Promise(setImmediate);
  expect(calls[1]).toEqual({type:'cancelMacPermissions',target:calls[0].requestId});
  expect(body.textContent).toContain('Мастер остановлен');
  expect(body.textContent).not.toContain('Оба разрешения подтверждены');
});
