import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportText } from './chat';
import { openDatabase, writeEvent } from './database';
import { sensitive, VoiceContext } from './voice-context';

let db: ReturnType<typeof openDatabase>;
let voice: VoiceContext;
beforeEach(() => {
  db = openDatabase(':memory:');
  voice = new VoiceContext(db);
});
afterEach(() => db.close());

function user(content: string, callId?: string) {
  writeEvent(db, 1, {type:'user', message:{content}, callId});
}

test('объединяет чат и звонок по порядку, на resume добавляет только звонок', () => {
  user('начало');
  writeEvent(db, 1, {type:'call_start', callId:'a'});
  user('что нового?', 'a');
  writeEvent(db, 1, {type:'result', result:'готово', callId:'a', uuid:'same-result'});
  writeEvent(db, 1, {type:'result', result:'готово', callId:'a', uuid:'same-result'});
  user('конец');
  expect(voice.context()).toMatch(/начало.*что нового.*готово.*конец/s);
  expect(voice.context().match(/готово/g)).toHaveLength(1);
  expect(voice.publicContext()).toBe(voice.context());
  expect(voice.resumeContext()).toBe('Звонок · Владелец: что нового?\nЗвонок · Secretary: готово');
});

test('выбирает последний отчёт с ID и забывает всё до сброса', () => {
  const child = {id:42, harness:'codex', folder:'/private/project'};
  user(reportText(child, 'первый'));
  user(reportText(child, 'второй'));
  user('вчера', 'a');
  expect(voice.latestReport()).toBe('Отчёт #42: второй');
  expect(voice.context()).toContain(voice.latestReport());
  expect(voice.publicContext()).not.toContain('второй');
  writeEvent(db, 1, {type:'context_reset'});
  user('сегодня');
  expect(voice.latestReport()).toBe('');
  expect(voice.publicReport()).toBe('');
  expect(voice.context()).toBe('Владелец: сегодня');
  expect(voice.publicContext()).toBe(voice.context());
  expect(voice.resumeContext()).toBe('');
});

test('для GPT проверяет последний отчёт целиком и не подменяет его предыдущим', () => {
  const child = {id:42, harness:'codex', folder:'/private/project'};
  for (const unsafe of ['файл /tmp/data', 'пароль abc', 'я'.repeat(6100) + ' Bearer xyz']) {
    user(reportText(child, 'готово'));
    expect(voice.publicReport()).toBe('Отчёт #42: готово');
    user(reportText(child, unsafe));
    expect(voice.publicReport()).toBe('Последний отчёт доступен только в чате.');
    expect(voice.latestReport()).toContain(unsafe);
  }
  expect(voice.publicContext()).toBe('');
});

test('не раскрывает служебные события, скрытые ответы, чужую историю, пути и секреты', () => {
  writeEvent(db, 2, {type:'result', result:'другая сессия'});
  for (const event of [
    {type:'system', message:{content:'инструкции'}},
    {type:'secret_request', name:'ключ'},
    {type:'result', result:'NO_REPLY детали'},
    {type:'result', hidden:true, result:'скрыто'},
    {type:'assistant', message:{content:[{type:'thinking', thinking:'мысли'}]}},
    {type:'cancelled', text:'отмена'},
  ]) writeEvent(db, 1, event);
  expect(voice.context()).toBe('');
  for (const text of ['~/notes', 'C:\\User\\me', '/tmp/key', 'пароль abc', 'sk-test123', 'Bearer xyz',
    'API_KEY=foo', 'token: abc', '1234567890123456', '-----BEGIN PRIVATE KEY-----\nabc']) user(text);
  writeEvent(db, 1, {type:'result', result:'cookie: xyz'});
  user('расскажи новости');
  expect(voice.publicContext()).toBe('Владелец: расскажи новости');
});

test('сохраняет свежие реплики в пределах 6000 символов вместе с метками', () => {
  user('старое');
  user('я'.repeat(8000), 'a');
  user('последнее');
  for (const text of [voice.context(), voice.publicContext()]) {
    expect(text.length).toBeLessThanOrEqual(6000);
    expect(text).toContain('яяя');
    expect(text).not.toContain('старое');
    expect(text.endsWith('последнее')).toBe(true);
  }
});

test('даёт локальному агенту только доступные оригиналы владельца без повторов', () => {
  const root = mkdtempSync(join(tmpdir(), 'voice-context-'));
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import {strict as assert} from 'node:assert';
      import {unlinkSync} from 'node:fs';
      import {saveFile, filePath} from './files';
      import {openDatabase, writeEvent} from './database';
      import {VoiceContext} from './voice-context';
      const db = openDatabase(':memory:');
      const voice = new VoiceContext(db);
      const upload = (name, type) => saveFile(new Request('http://localhost/?name=' + name,
        {method:'POST', headers:{'content-type':type}, body:'abc'}));
      const photo = await upload('photo.png', 'image/png');
      const doc = await upload('plan.txt', 'text/plain');
      const other = await upload('other.txt', 'text/plain');
      writeEvent(db, 1, {type:'agent_files', files:[other], text:''});
      const event = {type:'user', message:{content:'посмотри'}, files:[doc, photo],
        images:[{originalId:photo.id, data:'RAW_DATA'}]};
      writeEvent(db, 1, event);
      writeEvent(db, 1, event);
      for (const text of [voice.context(), voice.resumeContext()]) {
        for (const file of [photo, doc]) assert.equal(text.split(filePath(file)).length, 2);
        assert(!text.includes('other.txt') && !text.includes('RAW_DATA'));
      }
      assert.deepEqual(voice.publicContext().split('\\n'), ['Владелец: посмотри', 'Владелец: посмотри']);
      unlinkSync(filePath(doc));
      assert(!voice.context().includes('plan.txt'));
      assert(voice.resumeContext().includes(filePath(photo)));
      writeEvent(db, 1, {type:'context_reset'});
      assert.equal(voice.resumeContext(), '');
    `], {cwd:import.meta.dir, env:{...process.env, HOME:root}});
    expect({status:child.exitCode, error:child.stderr.toString()}).toEqual({status:0, error:''});
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('явный вопрос про последний отчёт не передаёт секреты и не выбирает старый вместо него', () => {
  const agent = {id:3,harness:'claude',folder:'/private'};
  user(reportText(agent,'Отправлено'));
  expect(voice.publicReport()).toBe('Отчёт #3: Отправлено');
  const pending = [{id:8,text:reportText(agent,'token=example')}];
  expect(voice.publicReport(pending)).toBe('Последний отчёт доступен только в чате.');
  expect(voice.latestReport(pending)).toContain('token=example');
  user(reportText(agent,'token=example'));
  expect(voice.publicReport()).toBe('Последний отчёт доступен только в чате.');
  expect(voice.latestReport()).toContain('token=example');
});

test('одинаковые реплики сохраняются, повторная запись с тем же ID пропускается', () => {
  for (const clientMessageId of ['first', 'first', 'second', undefined, undefined]) {
    writeEvent(db, 1, {type:'user', callId:'a', clientMessageId, message:{content:'Да'}});
    if (clientMessageId === 'second') writeEvent(db, 1, {type:'result', callId:'a', result:'Продолжить?'});
  }
  for (const text of [voice.context(), voice.publicContext(), voice.resumeContext()]) {
    expect(text.match(/Да/g)).toHaveLength(4);
    expect(text).toMatch(/Да.*Продолжить.*Да/s);
  }
});

test('исключает liveTranscript до обработки сброса, отчётов и реплик', () => {
  user(reportText({id:3, harness:'claude', folder:'/private'}, 'итог'));
  user('обычная реплика', 'a');
  for (const event of [
    {type:'context_reset'},
    {type:'user', message:{content:'[report #4 codex /tmp] скрытый'}},
    {type:'user', callId:'a', message:{content:'скрытый вопрос'}},
    {type:'result', callId:'a', result:'скрытый ответ'},
  ]) writeEvent(db, 1, {...event, liveTranscript:true});
  for (const text of [voice.context(), voice.publicContext(), voice.resumeContext()]) {
    expect(text).toContain('обычная реплика');
    expect(text).not.toContain('скрытый');
  }
  expect(voice.latestReport()).toBe('Отчёт #3: итог');
  expect(voice.publicReport()).toBe('Отчёт #3: итог');
});

test('закрывает короткие коды в истории и ожидающих отчётах', () => {
  expect(voice.publicReport([{id:1, text:'[report #1234 codex /tmp] готово'}])).toBe('Отчёт #1234: готово');
  for (const text of ['123', 'Для входа введите 123', 'Введите 1 2 3 для входа', 'Для авторизации — １２３', 'СМС: 42', 'из sms пришло AB12', 'пин-код 1234', 'ПИН 42', 'код из банка 77',
    'код: AB12', '123 — ваш код', 'код — 42', 'код для входа AB', 'код из СМС', 'PIN: 12', 'security code XY', 'код 42', 'OTP 123', 'CVV: 123', 'CVC 42', '2FA 42', 'passcode XY', '4321', '1 2 3 4', '１２３４５', '9-8-7-6']) {
    expect(sensitive(text)).toBe(true);
    user(text);
    expect(voice.publicReport([{id:1, text:'[report #3 codex /tmp] ' + text}]))
      .toBe('Последний отчёт доступен только в чате.');
  }
  user('Проверил код проекта, 12 тестов прошли');
  expect(voice.publicContext()).toBe('Владелец: Проверил код проекта, 12 тестов прошли');
});

test('сравнивает принятые и ожидающие отчёты по ID и ограничивает публичный ответ', () => {
  const agent = {id:3, harness:'claude', folder:'/private'};
  writeEvent(db, 1, {type:'user', queueId:8, message:{content:reportText(agent, 'СМС 42')}});
  const older = {id:7, text:reportText(agent, 'готово')};
  expect(voice.publicReport([older])).toBe('Последний отчёт доступен только в чате.');
  const newer = {id:9, text:reportText(agent, 'я'.repeat(6100))};
  const text = voice.publicReport([newer, older]);
  expect(text.length).toBe(6000);
  expect(text.endsWith('…')).toBe(true);
});

test('компактная история оставляет место соседним репликам, подробности тоже фильтруются', () => {
  user('начало');
  user('я'.repeat(500)+' пароль');
  user('ю'.repeat(500)+' конец');
  const compact = voice.publicContext();
  expect(compact).toContain('начало');
  expect(compact).toEndWith('…');
  expect(compact).not.toContain('яя');
  expect(voice.publicContext(true)).toEndWith('конец');
  expect(voice.publicContext(true)).not.toContain('яя');
});
