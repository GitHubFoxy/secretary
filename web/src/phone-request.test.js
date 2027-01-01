import {expect, test} from 'bun:test';
import {phoneCommand} from '../../server/android-command.js';
import {offerMenu, phoneRequest, phoneRoute, phoneLaunch} from './phone-request.js';

const request = 'Покажи цены Rostic’s на телефоне';
const phone = {eligible:true, host:true, ready:true, apps:['ru.kfc.kfc_delivery']};

test('запрос на телефоне остаётся черновиком до явного согласия для нужного пакета', () => {
  for (const text of [request,'Открой Ростикс на моём телефоне','Посмотри купоны в Android']) {
    expect(phoneRequest(text)).toBe(true);
    expect(phoneRoute(text,{...phone,ready:false})).toBe('profile');
    expect(phoneRoute(text,{...phone,host:false})).toBe('profile');
    expect(phoneRoute(text,phone,true)).toBe('blocked');
    expect(phoneRoute(text,phone)).toBeUndefined();
  }
  expect(phoneRoute(request,{...phone,apps:['ru.scrtrbot.coupons']})).toBe('profile');
  expect(phoneRequest('Покажи цены Rostic’s')).toBe(false);
  expect(phoneRequest('Расскажи о телефоне')).toBe(false);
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
  const trusted = {...phone,ready:false,active:true,trusted:true};
  expect(phoneRoute(request,trusted)).toBeUndefined();
  expect(phoneRoute(request,trusted,true)).toBe('blocked');
  expect(phoneRoute(request,{...trusted,trusted:false})).toBe('profile');
});

test('клиент направляет прямую прокрутку в доверенный канал даже с ПК', () => {
  const desktop = {eligible:true, host:true, trustHost:true};
  expect(phoneRoute('Прокрути на телефоне меню',desktop)).toBe('profile');
  expect(phoneRoute('Прокрути на телефоне меню',{...desktop,trusted:true})).toBeUndefined();
  expect(phoneRoute('Прокрути на телефоне меню',desktop,true)).toBe('blocked');
});
