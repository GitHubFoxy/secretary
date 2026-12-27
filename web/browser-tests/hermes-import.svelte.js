// Pass tests/hermes-import/synthetic.json as a string on a blank Vite page.
import { mount, unmount } from 'svelte';
import ProfileScreen from '../src/components/ProfileScreen.svelte';
import '../src/app.css';

export async function checkHermes(source, snapshot = async () => {}) {
  const calls = [];
  const props = $state({connected:true, request:cmd => new Promise((resolve, reject) => calls.push({cmd, resolve, reject}))});
  const context = new Map([['hostFetch', async () => Response.json(null)]]);
  const screen = mount(ProfileScreen, {target:document.body, props, context});
  const frame = () => new Promise(requestAnimationFrame);
  const check = (ok, label) => { if (!ok) throw Error(label); };
  const button = text => [...document.querySelectorAll('button')].find(el => el.textContent.includes(text));
  const visible = text => document.body.innerText.includes(text);
  const boxes = () => [...document.querySelectorAll('input[type=checkbox]')];
  const items = JSON.parse(source).items.map(({kind, session, position, name, text}) => ({
    key:session ? 'message:' + session + ':' + position : name ? 'skill:' + name : kind, text, duplicate:false
  }));
  function take(action) {
    check(calls.length === 1, 'Число запросов ' + action);
    const call = calls.shift();
    check(call.cmd.action === action && call.cmd.type === 'hermesImport', action);
    return call;
  }
  async function choose(text) {
    const input = document.querySelector('input[type=file]');
    const files = new DataTransfer();
    files.items.add(new File([text], 'synthetic.json', {type:'application/json'}));
    input.files = files.files;
    input.dispatchEvent(new Event('change', {bubbles:true}));
    await frame();
    for (let i=0; i<60 && !calls.length && !document.querySelector('[role=alert]'); i++) await frame();
  }
  async function shot(name) {
    check([...document.querySelectorAll('div,section,label')].every(el => el.scrollWidth <= el.clientWidth), 'Переполнение');
    await snapshot(name);
  }
  const confirm = window.confirm;
  try {
    button('Импорт Hermes').click();
    await frame();
    take('list').resolve({batches:[]});
    await frame();
    await choose('{');
    check(!calls.length && visible('Проверьте формат'), 'Неверный JSON');
    await choose(source);
    const first = take('preview');
    check(first.cmd.source === source && first.cmd.selected.length === 0, 'Пустой выбор');
    first.resolve({batches:[], preview:{items, digest:'empty'}});
    await frame();
    check(button('Проверить выбор').disabled && boxes().every(b => !b.checked), 'Нет согласия по умолчанию');
    boxes()[1].click();
    boxes()[4].click();
    await frame();
    await shot('preview');
    button('Проверить выбор').click();
    await frame();
    const review = take('preview');
    check(review.cmd.selected.join() === '1,4', 'Индексы');
    review.resolve({batches:[], preview:{items, digest:'selection'}});
    await frame();
    check(!visible(items[0].text) && visible(items[1].text), 'Только выбранные');
    await shot('confirm');
    button('Изменить выбор').click();
    await frame();
    check(boxes()[1].checked && boxes()[4].checked, 'Выбор сохранён');
    boxes()[4].click();
    await frame();
    const scroll = document.querySelector('.overflow-y-auto');
    scroll.style.maxHeight = '300px';
    scroll.scrollTop = scroll.scrollHeight;
    button('Проверить выбор').click();
    const edited = take('preview');
    check(edited.cmd.selected.join() === '1', 'Изменённый выбор');
    edited.resolve({batches:[], preview:{items, digest:'edited'}});
    await frame();
    check(scroll.scrollTop === 0 && !visible(items[4].text), 'Начало согласования');
    scroll.style.maxHeight = '';
    button('Изменить выбор').click();
    await frame();
    boxes()[4].click();
    await frame();
    button('Проверить выбор').click();
    take('preview').resolve({batches:[], preview:{items, digest:'final'}});
    await frame();
    button('Подтвердить импорт').click();
    button('Подтвердить импорт').click();
    const apply = take('apply');
    check(apply.cmd.source === source && apply.cmd.selected.join() === '1,4' && apply.cmd.digest === 'final', 'Согласование');
    const batch = {id:'sample-01', digest:'stored', count:2, created:1798351200000, items:[items[1],items[4]]};
    apply.resolve({batches:[batch]});
    await frame();
    document.querySelector('summary').click();
    await frame();
    await shot('archive');
    window.confirm = () => false;
    button('Отозвать').click();
    check(!calls.length, 'Отмена отзыва');
    window.confirm = () => true;
    button('Отозвать').click();
    const rollback = take('rollback');
    check(rollback.cmd.id === batch.id && rollback.cmd.digest === batch.digest && !('source' in rollback.cmd), 'Откат');
    rollback.resolve({batches:[]});
    await frame();
    check(visible('Архив пуст'), 'Архив после отката');
    const unsafe = '<img src=x>\n' + 'x'.repeat(160);
    await choose(source);
    take('preview').resolve({batches:[], preview:{digest:'next', items:[{...items[0], duplicate:true}, {...items[1], text:unsafe}]}});
    await frame();
    check(boxes()[0].disabled && visible(unsafe) && !document.querySelector('img'), 'Дубликат и обычный текст');
    boxes()[1].click();
    await frame();
    button('Проверить выбор').click();
    const old = take('preview');
    props.connected = false;
    await frame();
    check(!visible(unsafe), 'Нет связи');
    props.connected = true;
    await frame();
    take('list').reject(Error('Нет доступа'));
    await frame();
    old.resolve({batches:[batch], preview:{items, digest:'obsolete'}});
    await frame();
    check(visible('Нет доступа') && !document.querySelector('input,summary') && !calls.length, 'Старый ответ');
  } finally {
    window.confirm = confirm;
    await unmount(screen);
  }
}
