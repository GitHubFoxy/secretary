import { mount, unmount } from 'svelte';
import SkillsScreen from '../src/components/SkillsScreen.svelte';
import '../src/app.css';

const frame = () => new Promise(requestAnimationFrame);
const agent = {id:7, name:'Редактор', harness:'codex'};
const content = '# Итоги недели\nВыбери пять главных событий.\nДобавь ссылки на источники.';
const draft = {version:3, digest:'fixture-3', content:content.replace('пять', 'три') + '\nЗаверши списком открытых вопросов.'};
const item = {name:'Дайджест', revision:6, active:2, content, versions:[2,1], draft};
const data = {scope:'Проект «Журнал»', epoch:12, items:[item]};
const click = text => [...document.querySelectorAll('button')].find(b => b.textContent.includes(text)).click();
function show(request) {
  const props = $state({agent, connected:true, request:cmd => cmd.type.startsWith('review')
    ? request(cmd) : Promise.resolve({...data, ...cmd, items:[], harness:'codex'})});
  const screen = mount(SkillsScreen, {target:document.body, props});
  return {screen, props};
}

export async function previewReview() {
  show(async () => data);
  await frame();
  click(item.name);
  await frame();
  document.querySelector('[aria-label="Обновить навыки на проверке"]').closest('section').scrollIntoView();
}

export async function checkReview() {
  const pending = [];
  const {screen, props} = show(cmd => new Promise((resolve, reject) => pending.push({cmd, resolve, reject})));
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const visible = text => document.body.innerText.includes(text);
  const original = window.confirm;
  const refresh = () => document.querySelector('[aria-label="Обновить навыки на проверке"]').click();
  async function decision(label, action, fields, result) {
    let prompt;
    window.confirm = message => { prompt = message; return true; };
    click(label);
    check(prompt.includes('контекст модели') === ['approve', 'revoke'].includes(action), 'Предупреждение о контексте');
    check(pending.length === 1, action);
    const {cmd, resolve} = pending.shift();
    const expected = {type:'reviewSkillDecision', id:7, scope:data.scope, epoch:12, name:item.name,
      revision:item.revision, decision:action, ...fields};
    check(Object.keys(cmd).length === Object.keys(expected).length &&
      Object.entries(expected).every(([key, value]) => cmd[key] === value), JSON.stringify(cmd));
    resolve({...data, items:[result]});
    await frame();
  }
  try {
    await frame();
    const read = pending.shift();
    check(read.cmd.type === 'reviewSkills' && read.cmd.id === 7, 'Чтение');
    const text = '<img src=x>\n' + 'x'.repeat(160);
    read.resolve({...data, items:[{...item, draft:{...draft, content:text}}]});
    await frame();
    click(item.name);
    await frame();
    check(visible(text) && !document.querySelector('img') && visible('−') && visible('+'), 'Текст и разница');
    check([...document.querySelectorAll('section, pre, section div')].every(el => el.scrollWidth <= el.clientWidth), 'Переполнение');
    window.confirm = question => {
      check([item.name, data.scope, 'версию 3'].every(s => question.includes(s)), 'Подтверждение');
      return false;
    };
    click('Одобрить');
    check(!pending.length, 'Отмена');
    const active = {...item, draft:null};
    await decision('Отклонить', 'reject', {digest:draft.digest, version:3}, active);
    document.querySelectorAll('details')[1].open = true;
    await decision('В черновик', 'restore', {version:2}, item);
    check(visible('Черновик версии 3') && visible('Активная версия 2'), 'Восстановление');
    await decision('Одобрить', 'approve', {digest:draft.digest, version:3}, {...active, active:3, content:draft.content});
    check(visible('Активная версия 3'), 'Одобрение');
    await decision('Отключить', 'revoke', {}, {...active, active:null, content:null});
    check(visible('Отключён'), 'Отзыв');
    refresh();
    const old = pending.shift();
    props.agent = {...agent, id:8};
    await frame();
    const next = pending.shift();
    check(next.cmd.id === 8 && !visible(item.name), 'Смена чата');
    props.connected = false;
    await frame();
    props.connected = true;
    await frame();
    pending.shift().resolve({...data, items:[]});
    await frame();
    check(['Для задачи «Сигналы»: …', 'Поправка для задачи «Сигналы»: …', '«Способ верный»'].every(visible), 'Подсказка при пустом списке');
    old.resolve(data);
    next.reject(Error('Устарело'));
    await frame();
    check(visible('Нет навыков для проверки') && !visible(item.name) && !visible('Устарело'), 'Старые ответы');
  } finally {
    window.confirm = original;
    await unmount(screen);
  }
}
