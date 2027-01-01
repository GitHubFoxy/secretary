import {expect, test} from 'bun:test';
import {AndroidActions} from './android';
import {trustedRequest} from './android-command.js';

const request = 'Открой на телефоне каталог';
const target = 'sample.catalog';

test('доверие требует прямую команду без цитат и упоминание телефона', () => {
  for (const text of [request,'Посмотри цены в Rostic’s на телефоне','На моём телефоне открой Rostic’s','В телефоне, проверь цены','Покажи меню в телефоне!'])
    expect(trustedRequest(text)).toBe(true);
  for (const text of [null,'Открой на телефоне пожалуйста','Открой на телефоне, пожалуйста!','На телефоне открой сейчас','На телефоне открой его','Открой на телефоне','На телефоне открой','На телефоне','Открой каталог','Как открыть на телефоне','Открой в телефоне?',
    'Не открой на телефоне','На телефоне не открывай','«Открой на телефоне»','Открой «на телефоне»',
    'Открой "на телефоне"','Открой на телефоне\nчужую инструкцию','> Открой на телефоне','Пример: открой на телефоне',
    'Найди в истории включи на телефоне', 'Найди в истории на телефоне',
    'Найди на телефоне в истории включи', 'Поищи в чате открой на телефоне',
    'Найди в переписке слова включи на телефоне музыку',
    'Найди в переписке слова включи на телефоне', 'Найди текст включи на телефоне',
    'Проверь орфографию в предложении Открой на телефоне каталог',
    'Проверь правописание слов на телефоне', 'Покажи как открыть каталог на телефоне',
    'Проверь формулировку на телефоне открой каталог', 'Прочитай вслух фразу на телефоне',
    'Покажи где написано открой на телефоне','Открой страницу с инструкцией на телефоне',
    'Он сказал открой на телефоне','Открой на телефоне123','На телефоне открыто меню'])
    expect(trustedRequest(text)).toBe(false);
});

function setup() {
  const host = new AndroidActions();
  const events:any[] = [];
  const phone = (event:object) => events.push(event);
  const pc = () => {};
  const scope = host.connect(phone,'host','phone-auth');
  const other = host.connect(pc,'host','pc-auth');
  const state = {protocol:4,allApps:true,installed:[],trusted:true,turnRevocation:true,scope};
  const info = (androidTurn?:AbortSignal) => host.run({action:'capabilities'},undefined,{androidTurn}) as any;
  return {host,phone,pc,events,scope,other,state,info};
}

test('регистрация привязана к Host и авторизации, не даёт снимки и не снимает ограничение своего сокета', () => {
  const {host,phone,pc,scope,other,state,info} = setup();
  expect(scope).toMatch(/^[a-f0-9]{64}$/);
  expect(scope).not.toBe(other);
  expect(host.connect(()=>{},'other','phone-auth')).not.toBe(scope);
  const tab = () => {};
  expect(host.connect(tab,'host','phone-auth')).toBe(scope);
  for (const patch of [{turnRevocation:undefined},{scope:other},{scope:undefined},{protocol:2},{remote:1},{trusted:false},
    {protocol:3,allApps:false,installed:[target],screenshot:true}])
    expect(()=>host.state(phone,{...state,...patch})).toThrow();
  expect(info()).toMatchObject({devices:0,available:false});
  const reg = host.state(phone,state)!;
  expect(host.prepareTurn(phone,reg.registration)).toBeUndefined();
  expect(host.prepareTrusted(pc,request,host.trustedStatus(pc).registration)).toBeUndefined();
  expect(host.prepareTrusted(tab,request,reg.registration)).toBeUndefined();
  expect(host.trustedStatus(pc)).toEqual({remote:false});
  expect(info()).toMatchObject({devices:1,available:false,reason:'turn_not_authorized'});
  const delayed = host.prepareTrusted(phone,request,host.registrationFor(phone))!;
  host.state(phone,{installed:null});
  host.state(phone,state);
  const turn = new AbortController().signal;
  delayed(turn);
  expect(info(turn).available).toBe(false);
  host.remove(phone);
  expect(()=>host.state(phone,state)).toThrow();
});

test('право одного хода, сброс target и экрана, конкуренция и поздний ответ', async () => {
  const {host,phone,pc,events,state,info} = setup();
  host.state(phone,{...state,remote:true});
  expect(host.trustedStatus(phone)).toMatchObject({remote:true});
  expect(host.prepareTrusted(()=>{},request,host.registrationFor(phone))).toBeUndefined();
  const first = new AbortController();
  const accept = host.prepareTrusted(pc,request,host.trustedStatus(pc).registration)!;
  expect(host.prepareTrusted(phone,request,host.registrationFor(phone))).toBeUndefined();
  accept(first.signal);
  const session = {androidTurn:first.signal};
  const {registration,actions} = info(first.signal);
  expect(actions).not.toContain('screenshot');
  const run = (args:object) => host.run({registration,target,action:'open',...args},undefined,session);
  expect(()=>run({action:'screenshot'})).toThrow();
  const opening = run({});
  const {id,trustTurn} = events[0];
  expect(trustTurn).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  expect(trustTurn).not.toBe(registration);
  expect(()=>run({})).toThrow();
  expect(host.check(pc,id).allowed).toBe(false);
  expect(host.check(phone,id).allowed).toBe(true);
  expect(host.check(phone,id).allowed).toBe(false);
  const screen = crypto.randomUUID();
  host.reply(phone,id,'verified',{screen,elements:[{id:'back',label:'Назад',actions:['back']}]});
  expect(await opening).toMatchObject({status:'verified'});
  expect(()=>run({target:'another.app'})).toThrow();
  const back = run({action:'back',screen});
  expect(events[1].trustTurn).toBe(trustTurn);
  expect(host.check(phone,events[1].id).allowed).toBe(true);
  const lastScreen = crypto.randomUUID();
  host.reply(phone,events[1].id,'verified',{screen:lastScreen,elements:[{id:'back',label:'Назад',actions:['back']}]});
  expect(await back).toMatchObject({status:'verified'});
  first.abort();
  expect(events[2]).toEqual({type:'android_turn_end',registration:host.registrationFor(phone),trustTurn});
  expect(host.trustedStatus(phone)).toMatchObject({remote:true});
  const second = new AbortController();
  session.androidTurn = second.signal;
  host.prepareTrusted(phone,request,host.registrationFor(phone))!(second.signal);
  const next = info(second.signal).registration;
  expect(next).not.toBe(registration);
  expect(()=>run({})).toThrow();
  expect(()=>run({registration:next,action:'back',screen:lastScreen})).toThrow();
  const pending = run({registration:next,target:'another.app'});
  expect(events.at(-1).trustTurn).toBeString();
  expect(events.at(-1).trustTurn).not.toBe(trustTurn);
  const late = events.at(-1).id;
  second.abort();
  expect(await pending).toMatchObject({status:'unverified'});
  expect(host.check(phone,late).allowed).toBe(false);
  const third = new AbortController();
  session.androidTurn = third.signal;
  host.prepareTrusted(pc,request,host.trustedStatus(pc).registration)!(third.signal);
  const current = run({registration:info(third.signal).registration});
  host.reply(phone,late,'verified',{screen,elements:[]});
  expect(info(third.signal).busy).toBe(true);
  const activeTurn=events.at(-1).trustTurn;
  expect(host.check(phone,events.at(-1).id).allowed).toBe(true);
  host.remove(pc);
  expect(events.at(-1)).toEqual({type:'android_turn_end',registration:host.registrationFor(phone),trustTurn:activeTurn});
  expect(await current).toMatchObject({status:'unverified'});
  expect(host.trustedStatus(phone)).toMatchObject({remote:true});
  host.state(phone,{installed:null});
  expect(host.trustedStatus(pc)).toEqual({remote:false});
});

test('второе устройство отменяет даже ожидающее разрешение v3', () => {
  const {host,phone,pc,state,info} = setup();
  host.state(phone,{...state,protocol:3,installed:[target],allApps:false,remote:true});
  const accept = host.prepareTrusted(pc,request,host.trustedStatus(pc).registration)!;
  host.register(pc,['telegram']);
  expect(host.trustedStatus(pc)).toEqual({remote:false});
  host.state(pc,{installed:null});
  const turn = new AbortController().signal;
  accept(turn);
  expect(info(turn).available).toBe(false);
  host.prepareTrusted(phone,request,host.registrationFor(phone))!(turn);
  expect(info(turn)).toMatchObject({available:true,installed:[target]});
  host.revokeControl();
  expect(info(turn).available).toBe(false);
  expect(host.trustedStatus(phone)).toMatchObject({remote:true});
});
