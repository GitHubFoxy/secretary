import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { compile, compileModule } from 'svelte/compiler';

const bundle = await Bun.build({
  entrypoints: [import.meta.path],
  target: 'browser', format: 'iife',
  define: {'import.meta.env': '{}'},
  plugins: [{ name: 'svelte', setup(build) {
    build.onLoad({filter: /profile\.test\.js$/}, () => ({loader: 'js', contents: `
      import { mount, flushSync } from 'svelte';
      import Profile from './ProfileScreen.svelte';
      window.render = props => flushSync(() => mount(Profile, {
        target:document.body, props, context:new Map([['hostFetch', window.fetch], ['geo', {state:{reminders:[]}}]])
      }));
    `}));
    build.onLoad({filter: /\.svelte\.js$/}, async ({path}) => ({
      loader: "js", contents: compileModule(await Bun.file(path).text(), {filename:path}).js.code,
    }));
    build.onLoad({filter: /\.svelte$/}, async ({path}) => ({
      loader: 'js', contents: compile(await Bun.file(path).text(), {filename:path}).js.code,
    }));
  }}],
});
const script = await bundle.outputs[0].text();
const settle = () => new Promise(setImmediate);

function page(props = {}, save) {
  const {window} = new JSDOM('', {url:'https://host.test'});
  window.fetch = async (url, options) => url === '/settings/owner' ? save(options) : Response.json(null);
  new Function('window', 'with (window) { ' + script + ' }')(window);
  window.render({ownerName:'Анна', nodes:[], request:async () => ({schedules:[]}), ...props});
  return window.document;
}

test('ошибка оставляет черновик имени, отмена возвращает сохранённое имя и фокус', async () => {
  const doc = page({}, () => new Response('ошибка', {status:500}));
  const edit = () => [...doc.querySelectorAll('button')].find(b => b.textContent.includes('Изменить имя'));
  expect(doc.querySelector('form')).toBeNull();
  edit().click();
  await settle();
  const input = doc.querySelector('#owner-name');
  expect(doc.activeElement).toBe(input);
  input.value = 'Нина';
  input.dispatchEvent(new doc.defaultView.Event('input', {bubbles:true}));
  await settle();
  doc.querySelector('form button:not([type])').click();
  await settle();
  expect(doc.body.textContent).toContain('Не удалось сохранить');
  expect(input.value).toBe('Нина');
  expect(doc.activeElement).toBe(input);
  doc.querySelector('form button[type=button]').click();
  await settle();
  expect(doc.activeElement).toBe(edit());
  expect(edit().textContent).toContain('Анна');
});

test('из профиля возврат ведёт к выбранной строке', async () => {
  const doc = page();
  const row = [...doc.querySelectorAll('button')].find(b => b.textContent.includes('Устройства и подключения'));
  row.click();
  await settle();
  expect(doc.activeElement.getAttribute('aria-label')).toBe('Назад');
  doc.activeElement.click();
  await settle();
  expect(doc.activeElement.textContent).toContain('Устройства и подключения');
});

for (const initialScreen of ['schedules', 'calls']) {
  test('прямой вход и выход без промежуточного профиля · ' + initialScreen, async () => {
    let closed = false;
    const doc = page({initialScreen, onback:() => closed = true});
    await settle();
    expect(doc.querySelector('h1').textContent).toBe(initialScreen === 'calls' ? 'Звонки' : 'Расписания');
    doc.querySelector('[aria-label="Назад"]').click();
    expect(closed).toBe(true);
  });
}

test('из управления телефоном возврат ведёт к месту входа', async () => {
  let action;
  const props = {phone:{}, onphone:value => action = value};
  const profile = page(props);
  profile.querySelector('[data-screen="phone"]').click();
  await settle();
  profile.activeElement.click();
  await settle();
  expect(profile.activeElement.dataset.screen).toBe('phone');
  expect(action).toBeUndefined();

  const direct = page({...props, initialPhone:true});
  direct.querySelector('[aria-label="Назад"]').click();
  expect(action).toBe('chat');
});

test('из управления телефоном через устройства возврат открывает устройства', async () => {
  const doc = page({phone:{apk:true},initialMachines:true});
  await settle();
  const phone = [...doc.querySelectorAll('button')].find(b => b.textContent.includes('Этот телефон'));
  phone.click();
  await settle();
  expect(doc.querySelector('h1').textContent).toBe('Управление телефоном');
  doc.querySelector('[aria-label="Назад"]').click();
  await settle();
  expect(doc.querySelector('h1').textContent).toBe('Устройства и подключения');
});

test('часы ограничивают расписания текущим чатом или непосредственным родителем Worker', async () => {
  const sessions = [
    {id:1, secretary:true, parent_id:null},
    {id:2, name:'Проект', parent_id:1},
    {id:3, name:'Группа', parent_id:2},
    {id:4, name:'Исполнитель', parent_id:3},
    {id:5, name:'Отдельный', parent_id:null},
  ];
  const schedules = sessions.map(({id}) => ({id, session_id:id, text:'Задача ' + id, cron:null}));
  const request = async () => ({schedules, timeZone:'UTC'});
  const tasks = doc => [...doc.querySelectorAll('summary > span:first-child')].map(el => el.textContent);
  for (const [index, owner] of [[0,1],[1,2],[2,2],[3,3],[4,5]]) {
    const doc = page({initialScreen:'schedules', scheduleChat:sessions[index], sessions, request});
    await settle();
    expect(tasks(doc)).toEqual(['Задача ' + owner]);
    expect(doc.querySelector('[aria-label="Сессия"]')).toBeNull();
    expect(doc.querySelector('[aria-label="Тип расписания"]')).not.toBeNull();
    if (index === 3) expect(doc.body.textContent).toContain('Родительский чат · Группа');
  }
  const doc = page({sessions, request});
  doc.querySelector('[data-screen="schedules"]').click();
  await settle();
  expect(tasks(doc)).toEqual(schedules.map(row => row.text));
  expect(doc.querySelector('[aria-label="Сессия"]').value).toBe('all');
});
