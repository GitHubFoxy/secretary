import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { compile } from 'svelte/compiler';

const bundle = await Bun.build({
  entrypoints: [import.meta.path],
  target: 'browser', format: 'iife',
  plugins: [{ name: 'svelte', setup(build) {
    build.onLoad({filter: /mcp-servers\.test\.js$/}, () => ({loader: 'js', contents: `
      import { mount } from 'svelte';
      import McpServers from './McpServers.svelte';
      mount(McpServers, {target: document.body, props: {request: window.request}});
    `}));
    build.onLoad({filter: /\.svelte$/}, async ({path}) => ({
      loader: 'js', contents: compile(await Bun.file(path).text(), {filename: path}).js.code,
    }));
  }}],
});
const script = await bundle.outputs[0].text();
const tick = () => new Promise(setImmediate);
const server = {name: 'docs', enabled: true, roles: ['secretary', 'worker'], type: 'http',
  url: 'https://docs.example.org/' + 'a'.repeat(120), headers: {}};

async function page(save, load = () => ({servers:[server]})) {
  const {window} = new JSDOM('', {url: 'https://host.test'});
  window.request = msg => msg.type === 'mcpList' ? load() : save(msg);
  new Function('window', 'with (window) { ' + script + ' }')(window);
  await tick();
  return window.document.body;
}

test('полный URL раскрывается без сохранения, переключение роли сохраняет остальные права', async () => {
  const messages = [];
  const body = await page(msg => messages.push(msg));
  body.querySelector('summary').click();
  expect(body.querySelector('details[open]').textContent).toContain(server.url);
  expect(messages).toHaveLength(0);
  const workers = [...body.querySelectorAll('label')].filter(label => label.textContent.trim() === 'Workers');
  expect(workers).toHaveLength(1);
  workers[0].click();
  await tick();
  body.querySelector('[role=switch]').click();
  await tick();
  expect(messages).toEqual([
    {type: 'mcpSave', servers: [{...server, roles: ['secretary']}]},
    {type: 'mcpSave', servers: [{...server, roles: ['secretary'], enabled: false}]},
  ]);
});

test('ошибка сохранения возвращает состояние сервера и доступа', async () => {
  const body = await page(async () => { throw new Error('Нет связи'); });
  for (const input of body.querySelectorAll('input')) {
    const checked = input.checked;
    input.click();
    await tick();
    expect(body.querySelector('[role=alert]').textContent).toContain('Нет связи');
    expect(input.checked).toBe(checked);
  }
});

test('до загрузки списка и после обрыва нельзя затереть существующие серверы', async () => {
  let reject;
  let attempt = 0;
  const writes = [];
  const body = await page(msg => writes.push(msg), () => ++attempt === 1
    ? new Promise((_, fail) => { reject = fail; }) : {servers:[server]});
  expect(body.textContent).not.toContain('Добавить сервер');
  reject(Error('Нет связи'));
  await tick();
  expect(body.textContent).not.toContain('Добавить сервер');
  [...body.querySelectorAll('button')].find(b => b.textContent === 'Повторить').click();
  await tick();
  expect(body.textContent).toContain(server.name);
  expect(body.textContent).toContain('Добавить сервер');
  expect(writes).toEqual([]);
});
