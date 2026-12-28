// Run on a blank Vite page.
import { mount, unmount } from 'svelte';
import SkillsScreen from '../src/components/SkillsScreen.svelte';
import '../src/app.css';

export async function checkTextSkills() {
  const agent = {id:7, name:'Проект', harness:'codex'};
  const pending = [];
  const request = cmd => ['agentSkills','reviewSkills'].includes(cmd.type)
    ? Promise.resolve({...cmd, scope:'fixture', epoch:1, harness:'codex', items:[]})
    : new Promise((resolve, reject) => pending.push({cmd, resolve, reject}));
  const props = $state({agent, connected:true, request});
  const screen = mount(SkillsScreen, {target:document.body, props});
  const frame = () => new Promise(requestAnimationFrame);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const button = label => document.querySelector(`button[aria-label="${label}"]`);
  const visible = text => document.body.innerText.includes(text);
  const item = {name:'Синтетический дайджест', version:3, versions:[3, 2, 1], text:'<img src=x>\n' + 'x'.repeat(120)};
  const data = {scope:'fixture', epoch:12, items:[item]};
  const confirm = window.confirm;
  try {
    await frame();
    const first = pending.shift();
    check(first.cmd.type === 'textSkills' && first.cmd.id === 7, 'Чтение');
    first.resolve(data);
    await frame();
    document.querySelector('summary').click();
    await frame();
    check(visible(item.text) && !document.querySelector('img'), 'Обычный текст');
    check([...document.querySelectorAll('section, details, p')].every(el => el.scrollWidth <= el.clientWidth), 'Переполнение');
    window.confirm = () => false;
    button('Откатить к версии 2').click();
    check(!pending.length, 'Отмена');
    window.confirm = () => true;
    button('Откатить к версии 2').click();
    button('Откатить к версии 1').click();
    check(pending.length === 1, 'Повторный откат');
    const rollback = pending.shift();
    const expected = {type:'textSkillRollback', id:7, scope:'fixture', epoch:12, name:item.name, version:2, expected:3};
    check(Object.entries(expected).every(([k,v]) => rollback.cmd[k] === v), 'Параметры отката');
    rollback.resolve({...data, items:[{...item, version:4, text:'Восстановлено'}]});
    await frame();
    check(visible('версия 4') && visible('Восстановлено'), 'Обновление после отката');
    button('Обновить процедуры').click();
    const old = pending.shift();
    props.agent = {...agent, id:8};
    await frame();
    const next = pending.shift();
    check(next.cmd.id === 8 && !visible(item.name), 'Смена агента');
    props.connected = false;
    await frame();
    props.connected = true;
    await frame();
    pending.shift().resolve({...data, items:[]});
    await frame();
    old.resolve(data);
    next.reject(Error('Устаревшая ошибка'));
    await frame();
    check(visible('Обученных процедур пока нет') && !visible(item.name) && !visible('Устаревшая ошибка'), 'Старые ответы');
    button('Обновить процедуры').click();
    pending.shift().reject(Error('Недоступно'));
    await frame();
    check(visible('Недоступно'), 'Ошибка чтения');
  } finally {
    window.confirm = confirm;
    await unmount(screen);
  }
}
