// Run on a blank Vite page. No CLI, network requests or real session data.
import { mount, unmount, tick } from 'svelte';
import SkillsScreen from '../src/components/SkillsScreen.svelte';
import '../src/app.css';

export async function checkSkills() {
  const agent = {id:7, name:'Проект', harness:'codex'};
  const calls = [];
  const item = {name:'review', description:'Проверка', sources:['Общие'], skill:true};
  const items = [item, {...item, name:'conflict', ambiguous:true}, {...item, name:'plan', skill:false}];
  const request = async command => {
    calls.push(command);
    if (['textSkills','reviewSkills'].includes(command.type)) return {scope:'fixture', epoch:1, items:[]};
    return {id:7, harness:'codex', items:items.slice()};
  };
  const show = agent => mount(SkillsScreen, {target:document.body, props:{agent, request, connected:true}});
  const frame = () => new Promise(requestAnimationFrame);
  function check(condition, message) { if (!condition) throw Error(message); }
  const screen = show(agent);
  await frame();
  check(document.body.innerText.includes('Доступные навыки · 1'), 'Неверное число навыков');
  check(document.body.innerText.includes('Совпадают имена · 1'), 'Не отмечен конфликт');
  check(document.body.innerText.includes('Команды агента · 1'), 'Команды смешаны с навыками');
  items.push({...item, name:'plugin-' + 'x'.repeat(100), sources:['Плагин']});
  Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Обновить')).click();
  await frame();
  check(document.body.innerText.includes('Плагин'), 'Каталог не обновился');
  check(document.documentElement.scrollWidth <= innerWidth, 'Горизонтальная прокрутка');
  await unmount(screen);
  const remote = show({...agent, node_id:42});
  await tick();
  check(document.body.innerText.includes('Удалённая машина'), 'Нет ограничения Node');
  check(calls.length === 4 && calls.every(c => c.id === 7) && calls.filter(c => c.type === 'agentSkills').length === 2, 'Запрос не для текущего чата');
  await unmount(remote);
}
