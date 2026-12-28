import { test, expect } from 'bun:test';
import { splitQueue, queuedCaption, shouldShowActivity, shouldShowSendNow } from './pending-message.js';

test('обычное сообщение при ходе честно показывает, что ждёт конца ответа', () => {
  expect(queuedCaption(false)).toBe('Ждёт завершения хода');
});

test('срочное сообщение идёт сразу и не получает дублирующую кнопку', () => {
  expect(queuedCaption(true)).toBe('Отправляется…');
  expect(shouldShowSendNow({urgent:true})).toBe(false);
});

test('кнопка «Отправить сейчас» доступна сразу, без таймера, но не для отправляемого сообщения', () => {
  expect(shouldShowSendNow({urgent:false})).toBe(true);
  expect(shouldShowSendNow({urgent:false, delivering:true})).toBe(false);
  expect(queuedCaption(false, true)).toBe('Отправляется…');
});

test('общий индикатор хода не дублирует ожидающее сообщение', () => {
  expect(shouldShowActivity({ sessionStatus: 'running', live: false, pendingCount: 1 })).toBe(false);
  expect(shouldShowActivity({ sessionStatus: 'idle', live: false, pendingCount: 1 })).toBe(false);
  expect(shouldShowActivity({ sessionStatus: 'running', live: false, pendingCount: 0 })).toBe(true);
  expect(shouldShowActivity({ sessionStatus: 'running', live: true, pendingCount: 0 })).toBe(false);
  expect(shouldShowActivity({ sessionStatus: 'idle', live: false, pendingCount: 0 })).toBe(false);
});

test('после ошибки запуска можно повторить даже срочную отправку, но не активную', () => {
  const interrupted = {urgent:true, sessionStatus:'interrupted', firstSeen:1};
  expect(shouldShowSendNow(interrupted)).toBe(true);
  expect(shouldShowSendNow({...interrupted, delivering:true})).toBe(false);
  expect(shouldShowSendNow({...interrupted, urgent:false, delivering:true})).toBe(false);
});

test('обычное ожидающее сообщение можно отправить сразу', () => {
  expect(shouldShowSendNow({urgent:false, delivering:false})).toBe(true);
});

test('отчёт остаётся в чате, одинаковые сообщения сохраняют порядок Host и отдельные ID', () => {
  const {reports, waiting} = splitQueue([
    {id:8, text:'Повтор', urgent:true},
    {id:2, report:{id:4, harness:'codex', folder:'/tmp/demo'}, text:'Готово'},
    {id:5, text:'Повтор', files:[{name:'план.pdf'}]},
  ], 'running');
  expect(reports).toMatchObject([{kind:'report', text:'Готово', report:{id:4}}]);
  expect(waiting.map(item => [item.id, item.sendNow])).toEqual([[8,false], [5,true]]);
  expect(waiting[1].images[0].name).toBe('план.pdf');
});

test('после сбоя панель отличает неудачную отправку от приостановленной', () => {
  const {waiting} = splitQueue([
    {id:1, urgent:true, clientMessageId:'a'},
    {id:2, clientMessageId:'b'},
    {id:3, delivering:true},
  ], 'interrupted', new Set(['a']));
  expect(waiting[0]).toMatchObject({retry:true, sendNow:true, caption:'Не удалось отправить'});
  expect(waiting[1]).toMatchObject({retry:true, caption:'Отправка приостановлена'});
  expect(waiting[2]).toMatchObject({retry:false, sendNow:false});
});

test('после сбоя запуска срочная задача и отчёт допускают повтор по исходному ID', () => {
  const {waiting, reports} = splitQueue([
    {id: 4, urgent:true, text:'Проверить'},
    {id: 5, urgent:true, report:{id:8, harness:'codex', folder:'/tmp/demo'}, text:'Готово'}
  ], 'interrupted');
  expect(waiting[0]).toMatchObject({id:4, sendNow:true, caption:'Отправка приостановлена'});
  expect(reports[0].queueId).toBe(5);
});

test('во время задержки до автоматического повтора ручная отправка недоступна', () => {
  const {waiting} = splitQueue([{id:1,text:'задача',retrying:true}], 'interrupted');
  expect(waiting[0]).toMatchObject({sendNow:false,caption:'Автоматический повтор…'});
});

test('сбой записи квитанции не обещает доставку и не предлагает повтор', () => {
  const item = {id: 42, mode:'steer', text:'поправка', delivering:true, uncertain:true};
  const {waiting} = splitQueue([item], 'interrupted');
  expect(waiting[0].caption).toContain('Нет подтверждения доставки');
  expect(waiting[0].sendNow).toBe(false);
});

test.each(['follow_up','steer','interrupt'])('ручной повтор %s доступен только при остановленной доставке', mode => {
  const item = {mode, id:7, text:'Задание'};
  expect(splitQueue([item], 'running').waiting[0].sendNow).toBe(false);
  expect(splitQueue([item], 'interrupted').waiting[0].sendNow).toBe(true);
  for (const flag of ['retrying', 'delivering', 'uncertain']) {
    expect(splitQueue([{...item, [flag]:true}], 'interrupted').waiting[0].sendNow).toBe(false);
  }
});

test('ожидающий отчёт использует текст сервера и допускает ручной повтор после сбоя', () => {
  const report = {mode:'steer', id:8, report:{id:5}, text:'[report #5 codex /tmp] Ответ', reportText:'Ответ'};
  expect(splitQueue([report], 'interrupted').reports[0]).toMatchObject({queueId:8, text:'Ответ', sendNow:true});
});

test('очередь сохраняет пустое тело и вложенный префикс, поддерживает отсутствие reportText', () => {
  const text = '[report #7 codex /tmp] ответ';
  for (const reportText of ['', null, undefined, '[report #8 codex /nested] ответ']) {
    const item = {id:1, report:{id:7}, text, reportText};
    const [card] = splitQueue([item]).reports;
    expect(card.text).toBe(reportText ?? text);
  }
});

test('текст из браузера ждёт без ручной отправки, передача видна только после начала доставки', () => {
  const item = {id:2, text:'B', mode:'steer', ownerInput:true};
  expect(splitQueue([item], 'running').waiting[0]).toMatchObject({sendNow:false,caption:'Ожидает передачи'});
  expect(splitQueue([{...item, delivering:true}], 'running').waiting[0]).toMatchObject({sendNow:false,caption:'Передаётся…'});
});

test('уточнение остаётся в ленте с исходным UUID до подтверждения', () => {
  const item = {id:23, clientMessageId:'uuid', text:'Уточнение', ownerInput:true, mode:'steer'};
  const rows = (patch, status='running') => splitQueue([{...item,...patch}],status).inline[0];
  expect(rows({})).toMatchObject({key:'uuid',kind:'user',text:'Уточнение',deliveryLabel:'В очереди · ожидает передачи'});
  expect(rows({delivering:true})).toMatchObject({key:'uuid',deliveryLabel:'Передаётся…'});
  expect(rows({mode:undefined,delivering:true,images:[{type:'image/png'}]}).images).toHaveLength(1);
  for (const patch of [{retrying:true},{uncertain:true},{ownerInput:false},{mode:'follow_up'}])
    expect(rows(patch)?.deliveryLabel).toBeUndefined();
  expect(rows({}, 'interrupted')?.deliveryLabel).toBeUndefined();
});

test('отметка сохранения доступна в очереди только для подтверждённого сообщения владельца', () => {
  const {waiting} = splitQueue([
    {id:1,clientMessageId:'a',text:'в очереди',receivedAt:100},
    {id:2,clientMessageId:'b',text:'без подтверждения',uncertain:true},
  ],'running');
  expect(waiting[0]).toMatchObject({acknowledged:true,receivedAt:100});
  expect(waiting[1].acknowledged).toBeFalsy();
});
