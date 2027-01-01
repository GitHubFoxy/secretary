// Запуск в отдельной вкладке локального Vite через import('/browser-tests/facts-check.js').then(m => m.run()).
// Для изоляции открывать на пустой HTML-странице без приложения.
import { mount, tick } from 'svelte';
import ProfileScreen from '../src/components/ProfileScreen.svelte';
import '../src/app.css';

const projects = [
  { id: 2, name: 'Каталог', folder: '/demo/shop', scope: 'a' },
  { id: 3, name: 'Магазин', folder: '/demo/shop', scope: 'b' },
  { id: 4, name: 'Архив', folder: '/demo/archive', scope: 'c' },
  { id: 5, name: 'Каталог', folder: '/demo/shop', scope: 'a' },
];
const calls = [];
let conflict = false, imported;
async function request(command, timeout) {
  calls.push(JSON.parse(JSON.stringify(command)));
  if (command.type === 'facts') {
    check(timeout > 0 && timeout <= 15000, 'Запрос памяти должен завершаться по таймауту');
    if (calls.length === 1) throw Object.assign(Error('Потерян ответ'), {uncertain:true});
  }
  if (conflict) throw Error('Версия изменилась');
  if (command.type === 'factJoin') projects[0].scope = 'b';
  if (command.file) imported = { key: command.key, value: command.value, source: command.file, version: 1, updatedAt: '2026-04-15T10:00:00Z' };
  if (command.type !== 'facts') return {};
  const scope = command.id === 1 ? 'general' : projects.find(p => p.id === command.id).scope;
  const facts = scope === 'a' ? [] : [{
    key: 'Формат отчёта', value: 'Сначала выводы, затем подробности.', version: 7,
    source: 'Владелец', updatedAt: '2026-04-15T09:00:00Z',
  }];
  const auto = { enabled: true, revision: 3, versions: [{
    id: 2, state: 'pending', instruction: 'Проверить количество', capabilities: ['summary.text'], permissions: [],
  }] };
  return { scope, projects, suggestions: command.id===1 ? [{value:'Мне удобнее кратко'}] : [], auto: command.id === 1 ? auto : undefined, facts: imported ? [imported] : facts, canJoin: command.id === 2 && scope === 'a' };
}

const file = 'memory.md', text = 'До\r\n  Проверить  сборку\r\nи тесты  \r\nПосле';
window.fetch = async (url, options) => {
  if (options?.method) throw Error('Неожиданная запись');
  if (url === '/settings/memory') return { ok: true, json: async () => ([file]) };
  if (url === '/settings/memory?name=' + file) return { ok: true, json: async () => ({ text, version: 'v3' }) };
  return { ok: true, json: async () => ({}) };
};
mount(ProfileScreen, { context: new Map([['hostFetch', window.fetch]]), target: document.body, props: { request, connected:true } });

function check(ok, message) {
  if (!ok) throw Error(message);
}
const find = selector => document.querySelector(selector);
const buttons = () => [...document.querySelectorAll('button')];
async function click(name) {
  const button = buttons().find(b => b.textContent.trim() === name);
  check(button && !button.disabled, name);
  button.click();
  await tick();
  await tick();
}
function fill(selector, value) {
  const input = find(selector);
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
function mutation(type, fields, id = 1, scope = 'general') {
  const command = calls.at(-2);
  for (const [key, value] of Object.entries({ type, id, scope, ...fields }))
    check(command[key] === value, type + ' ' + key);
  check(calls.at(-1).type === 'facts' && calls.at(-1).id === id, 'Повторное чтение');
}

export async function run(snapshot = async () => {}) {
  buttons().find(b => b.textContent.includes('Память')).click();
  await tick();
  await tick();
  await tick();
  check(calls.length === 2 && calls.every(c => c.type === 'facts' && c.id === 1), 'Один повтор чтения без записи');
  check(find('select').value === '1', 'Общая память по умолчанию');
  await snapshot('facts');
  find('summary').click();
  await click('Одобрить');
  mutation('autoSkillDecision', { action: 'approve', version: 2, revision: 3 });
  await click('Повторяющееся предпочтение. Проверить и добавить — Мне удобнее кратко');
  check(find('textarea').value==='Мне удобнее кратко' && !calls.some(c=>c.type==='factSave'), 'Нужно подтверждение');
  fill('input','Стиль');
  await tick();
  await click('Сохранить факт');
  mutation('factSave',{key:'Стиль',value:'Мне удобнее кратко',version:0});
  await click('Добавить факт');
  fill('input', 'Язык');
  fill('textarea', 'я'.repeat(301));
  await tick();
  check(find('form button').disabled, 'Лимит значения');
  fill('textarea', 'Русский');
  await tick();
  await click('Сохранить факт');
  mutation('factSave', { key: 'Язык', value: 'Русский', version: 0 });

  await click('Исправить');
  check(find('input').readOnly, 'Ключ неизменяем');
  fill('textarea', 'Кратко');
  conflict = true;
  await click('Сохранить факт');
  check(find('[role=alert]') && find('textarea').value === 'Кратко', 'Черновик при конфликте');
  conflict = false;
  await click('Сохранить факт');
  mutation('factSave', { key: 'Формат отчёта', value: 'Кратко', version: 7 });
  window.confirm = () => true;
  await click('Забыть');
  mutation('factForget', { key: 'Формат отчёта', version: 7 });
  const select = find('select');
  select.value = '2';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await tick();
  await snapshot('join');
  check(buttons().filter(b => b.textContent.includes('Привязать')).length === 1, 'Фильтр проектов');
  const beforeCancel = calls.length;
  window.confirm = () => false;
  await click('Привязать к #3 · Магазин');
  check(calls.length === beforeCancel, 'Отмена привязки');
  window.confirm = () => true;
  await click('Привязать к #3 · Магазин');
  mutation('factJoin', { from: 3, fromScope: 'b' }, 2, 'a');
  await click('Файлы Markdown');
  await tick();
  await click(file);
  await tick();
  find('textarea').setSelectionRange(3, find('textarea').value.indexOf('\nПосле'));
  await click('Выделенное в факт');
  check(find('textarea').value === 'Проверить  сборку\nи тесты' && find('textarea').readOnly, 'Фрагмент только для чтения');
  fill('input', 'Перед публикацией');
  await tick();
  await snapshot('review');
  await click('Сохранить факт');
  mutation('factSave', { key: 'Перед публикацией', value: 'Проверить  сборку\r\nи тесты', version: 0, file, fileVersion: 'v3' }, 2, 'b');
  await click('Исправить');
  check(!find('textarea').readOnly, 'Отдельное исправление после импорта');
  fill('textarea', 'Запустить тесты');
  await click('Сохранить факт');
  mutation('factSave', { key: 'Перед публикацией', value: 'Запустить тесты', version: 1, file: undefined, fileVersion: undefined }, 2, 'b');
}
