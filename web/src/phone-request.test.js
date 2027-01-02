import {expect, test} from 'bun:test';
import {phoneCommand} from '../../server/android-command.js';
import {offerMenu, phoneRoute, phoneLaunch} from './phone-request.js';

const request = 'Покажи цены Rostic’s на телефоне';
const phone = {eligible:true, host:true, ready:true, apps:['ru.kfc.kfc_delivery']};

test('обычная стрелка не открывает управление по словам в тексте', () => {
  const article = 'Агенты и управление задачами.\n\n' + 'Проверь пример. '.repeat(200) +
    '\n\nПосмотри цены Rostic’s на телефоне';
  for (const text of [article,article.replaceAll('\n',' '),request,'Открой Ростикс на моём телефоне','Посмотри купоны в Android']) {
    expect(phoneRoute(text,{...phone,apk:true,ready:false,trustHost:true})).toBeUndefined();
    expect(phoneRoute(text,{...phone,host:false})).toBeUndefined();
    expect(phoneRoute(text,{...phone,apps:['ru.scrtrbot.coupons']})).toBeUndefined();
  }
  expect(phoneRoute(article,{...phone,trustHost:true},true)).toBeUndefined();
});

test('управляющие команды остаются локальными при неподходящем контексте', () => {
  for (const mode of ['apps','on','off']) {
    const text = '/android '+mode;
    expect(phoneRoute(text,phone)).toBe(mode);
    expect(phoneRoute(text,{...phone,eligible:false})).toBe(mode === 'off' ? mode : 'blocked');
    expect(phoneRoute(text,phone,true)).toBe(mode === 'off' ? mode : 'blocked');
    expect(phoneRoute(text,{...phone,host:false})).toBe(mode === 'off' ? mode : 'profile');
  }
  for (const text of ['/androi','/android','/android apps extra',' /ANDROID off\nещё'])
    expect(phoneRoute(text,phone)).toBe('blocked');
  expect(phoneCommand('Объясни /android apps')).toBeUndefined();
});

test('покупка телефона и описание команды не запускают управление', () => {
  for (const text of ['Сравни цены на телефоны','Сравни цены на Android и iOS','Узнай цену на телефон','Покажи цены на телефонные карты'])
    expect(phoneRoute(text,{...phone,ready:false})).toBeUndefined();
  for (const text of ['[Голосовое 1:05] /android apps\n\nкомментарий','Фото\n /android on','[Голосовое 0:05] /android off'])
    expect(phoneRoute(text,phone)).toBe('blocked');
});

test('запуск привязан к показанной просьбе, без кодовой фразы', () => {
  const grant = {...phone, active:true, apk:true};
  expect(phoneLaunch(grant,'посмотри цены')).toBe('На моём телефоне · Rostic’s (ru.kfc.kfc_delivery)\nпосмотри цены');
  for (const text of ['дал','Дала!','Ок','  ','/android on','/compact'])
    expect(phoneLaunch(grant,text)).toBeUndefined();
  for (const flag of ['ready','active','host','apk','eligible'])
    expect(phoneLaunch({...grant,[flag]:false}, request)).toBeUndefined();
  expect(phoneLaunch({...grant,busy:true},request)).toBeUndefined();
  expect(phoneLaunch({...grant,apps:['com.test']},request)).toBeUndefined();
  expect(phoneLaunch({...grant,allApps:true,apps:[]},request)).toContain(request);
});

test('явная просьба посмотреть меню Rostic’s на Android предлагает выбор без выдачи доступа', () => {
  const device = {...phone, apk:true, ready:false};
  for (const text of ['Посмотри цены в Rostic’s', 'Сравни купоны Ростикс', 'Открой меню Rostics']) {
    expect(offerMenu(text,device)).toBe(true);
    expect(phoneRoute(text,device)).toBeUndefined();
    expect(offerMenu(text,{...device,eligible:false})).toBe(false);
    expect(offerMenu(text,{...device,apk:false})).toBe(false);
    expect(offerMenu(text,device,true)).toBe(false);
  }
  for (const text of ['Не открывай меню Ростикс', 'Поищи цены Rostics в интернете', 'Сравни цены Rostics на сайте', '«Посмотри цены в Ростикс»'])
    expect(offerMenu(text,device)).toBe(false);
});

test('доверенный телефон не открывает форму запуска при каждой прямой просьбе', () => {
  const trusted = {...phone,apk:true,trustHost:true,ready:false,active:true,trusted:true};
  expect(phoneRoute(request,trusted)).toBeUndefined();
  expect(phoneRoute(request,trusted,true)).toBe('blocked');
  expect(phoneRoute(request,{...trusted,trusted:false})).toBeUndefined();
});

test('клиент направляет прямую прокрутку в доверенный канал даже с ПК', () => {
  const desktop = {eligible:true, host:true, trustHost:true};
  expect(phoneRoute('Прокрути на телефоне меню',desktop)).toBe('remote');
  expect(phoneRoute('Прокрути на телефоне меню',{...desktop,trusted:true})).toBeUndefined();
  expect(phoneRoute('Прокрути на телефоне меню',desktop,true)).toBe('blocked');
});
