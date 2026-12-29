import {expect, test} from 'bun:test';
import {phoneCommand} from '../../server/android-command.js';
import {phoneRequest, phoneRoute} from './phone-request.js';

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
