import { test, expect, afterEach, setSystemTime } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuth } from './auth';
import { payload } from '../tests/connect-bio/server';

const origin = 'https://core.example';
const folders: string[] = [];
afterEach(()=>{ for (const dir of folders.splice(0)) rmSync(dir,{recursive:true}); });
const keys = () => generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const phoneKey = keys();
function proof({id,request}:any, key=phoneKey) {
  return {op:'finish',id,challenge:request.challenge,
    publicKey:key.publicKey.export({format:'der',type:'spki'}).toString('base64url'),
    signature:sign('sha256',payload(request),key.privateKey).toString('base64url')};
}
function fixture() {
  const home = mkdtempSync(join(tmpdir(),'core-connect-'));
  folders.push(home);
  const dir = join(home,'.secretary');
  let auth = openAuth(dir);
  const pair = ()=>'secretary='+auth.pair(auth.createCode(),'local');
  const owner = pair(), other = pair();
  async function send(cookie:string, data:any, domain=origin) {
    const body = JSON.stringify(data);
    const req = new Request(origin+'/api/connect',{method:'POST',body,headers:{
      cookie,origin:domain,'content-type':'application/json','content-length':String(body.length),
      'user-agent':'Firefox/123 Linux',
    }});
    const response = await auth.connect(req,'test');
    const header = response.headers.get('set-cookie');
    return {...(await response.json().catch(()=>({status:response.status}))),header,cookie:header?.split(';')[0]};
  }
  async function bind() {
    const r = await send(owner,{op:'bind'});
    expect((await send(owner,proof(r))).status).toBe('bound');
  }
  const restart = ()=>{auth=openAuth(dir);};
  return {home,send,owner,other,bind,restart};
}

test('только авторизованный инициатор может завершить привязку, домен и поля подписаны',async()=>{
  const {send,owner,other,bind}=fixture();
  expect((await send('',{op:'bind'})).status).toBe('unavailable');
  expect((await send(owner,{op:'bind'},'https://else.example')).status).toBe(403);
  const r=await send(owner,{op:'bind'});
  expect((await send(other,proof(r))).status).toBe('unavailable');
  r.request.origin='https://else.example';
  expect((await send(owner,proof(r))).status).toBe('invalid');
  await bind();
  expect((await send(other,{op:'bind'})).status).toBe('unavailable');
  expect((await send(other,{op:'revoke'})).status).toBe('unavailable');
});

test('выдача штатной сессии только исходному браузеру и только один раз',async()=>{
  const {send,owner,other,bind,restart}=fixture();
  await bind();
  restart();
  const a=await send('',{op:'start'}), b=await send('',{op:'start'});
  expect(a.header).toContain('HttpOnly');
  expect(a.challenge).toBeUndefined();
  const {id}=a;
  const r=await send(owner,{op:'inspect',id});
  expect(r.request.device).toBe('Firefox (Linux) '+id);
  expect((await send(a.cookie,{op:'claim',id})).status).toBe('waiting');
  expect((await send(other,proof(r))).status).toBe('unavailable');
  expect((await send(owner,proof(r))).status).toBe('approved');
  expect((await send(owner,proof(r))).status).toBe('stale');
  expect((await send(b.cookie,{op:'claim',id})).status).toBe('unavailable');
  expect((await send(b.cookie,{op:'claim',id:b.id})).status).toBe('waiting');
  const answers=await Promise.all([1,2].map(()=>send(a.cookie,{op:'claim',id})));
  expect(answers.map(x=>x.status).sort()).toEqual(['signed-in','stale']);
  const success=answers.find(x=>x.cookie);
  expect(success.header).toContain('HttpOnly; Secure; SameSite=Strict');
  expect((await send(success.cookie,{op:'state'})).status).toBe('other');
});

test('отмена, подмена ключа, отзыв до выдачи и перезапуск',async()=>{
  const {send,owner,bind,restart}=fixture();
  await bind();
  for (const scenario of ['phone','browser','key','restart','revoke']) {
    const {id,cookie}=await send('',{op:'start'});
    const r=await send(owner,{op:'inspect',id});
    if (scenario==='key') expect((await send(owner,proof(r,keys()))).status).toBe('invalid');
    else if (scenario==='restart') restart();
    else if (scenario==='revoke') {
      expect((await send(owner,proof(r))).status).toBe('approved');
      expect((await send(owner,{op:'revoke'})).status).toBe('revoked');
      await bind();
    } else expect((await send(scenario==='phone'?owner:cookie,{op:'cancel',id})).status).toBe('cancelled');
    expect((await send(owner,proof(r))).status).toBe('stale');
    expect((await send(cookie,{op:'claim',id})).status).toBe('stale');
  }
});

test('срок нельзя продлить одобрением, новый запрос заменяет старый только у его браузера',async()=>{
  const {send,owner,bind}=fixture();
  await bind();
  const first=await send('',{op:'start'});
  const next=await send(first.cookie,{op:'start'});
  expect((await send(owner,{op:'inspect',id:first.id})).status).toBe('stale');
  const r=await send(owner,{op:'inspect',id:next.id});
  expect((await send(owner,proof(r))).status).toBe('approved');
  try {
    setSystemTime(new Date(next.expiresAt));
    expect((await send(next.cookie,{op:'claim',id:next.id})).status).toBe('stale');
  } finally { setSystemTime(); }
});

test('другой профиль не видит привязку и не может получить одобренную сессию',async()=>{
  const a=fixture(), b=fixture();
  await a.bind();
  expect((await b.send(b.owner,{op:'state'})).status).toBe('unbound');
  const {id,cookie}=await a.send('',{op:'start'});
  const request=await a.send(a.owner,{op:'inspect',id});
  expect((await b.send(b.owner,proof(request))).status).toBe('stale');
  expect((await a.send(a.owner,proof(request))).status).toBe('approved');
  expect((await b.send(cookie,{op:'claim',id})).status).toBe('stale');
  expect((await a.send(cookie,{op:'claim',id})).status).toBe('signed-in');
});

test('сервер ограничивает число запросов и погашает неверную подпись',async()=>{
  const {send,owner,bind}=fixture();
  await bind();
  const {id}=await send('',{op:'start'});
  const r=await send(owner,{op:'inspect',id});
  const valid=proof(r);
  r.request.device='Other';
  expect((await send(owner,proof(r))).status).toBe('invalid');
  expect((await send(owner,valid)).status).toBe('stale');
  for (let i=0;i<10;i++) await send('',{op:'start'});
  expect((await send('',{op:'start'})).status).toBe('limited');
});

test('локальный сброс отменяет привязку, ожидающий вход и одобрение без перезапуска Core',async()=>{
  const {home,send,owner,other,bind}=fixture();
  const reset = (...args:string[])=>Bun.spawnSync(['bash','./secretary','connect-reset',...args],{
    cwd:join(import.meta.dir,'..'), env:{HOME:home,PATH:process.env.PATH},
  }).exitCode;
  const old=await send(other,{op:'bind'});
  await bind();
  const waiting=await send('',{op:'start'});
  const approved=await send('',{op:'start'});
  const confirm=await send(owner,{op:'inspect',id:approved.id});
  expect((await send(owner,proof(confirm))).status).toBe('approved');
  expect((await send(other,{op:'reset'})).status).toBe('unavailable');
  expect((await send(other,{op:'revoke'})).status).toBe('unavailable');
  expect(reset()).toBe(2);
  expect(reset(origin+'/path')).toBe(2);
  expect(reset('https://another.example')).toBe(0);
  expect((await send(owner,{op:'state'})).status).toBe('bound');
  expect((await send(waiting.cookie,{op:'claim',id:waiting.id})).status).toBe('waiting');
  expect(reset(origin)).toBe(0);
  expect((await send(other,proof(old))).status).toBe('stale');
  expect((await send(owner,{op:'inspect',id:waiting.id})).status).toBe('stale');
  expect((await send(approved.cookie,{op:'claim',id:approved.id})).status).toBe('stale');
  expect((await send(owner,{op:'state'})).status).toBe('unbound');
  const pending=await send(other,{op:'bind'});
  expect(reset(origin)).toBe(0);
  expect((await send(other,proof(pending))).status).toBe('stale');
  expect((await send(other,proof(await send(other,{op:'bind'}),keys()))).status).toBe('bound');
  expect((await send(owner,{op:'revoke'})).status).toBe('unavailable');
});
