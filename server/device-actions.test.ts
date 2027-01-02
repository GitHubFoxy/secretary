import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {Sessions} from './sessions';
import {deviceRequest} from './device-actions';
import {chatTranscript} from './chat';

const request='Включи вот это видео с мака на телевизоре и кондиционер а то жарко';

test('Только однозначные действия, без подстановок, цитат, условий и частичного разбора',()=>{
  expect(deviceRequest(request)).toEqual(['video','cool']);
  expect(deviceRequest('Включи вот это видео смака на телевизоре и кондиционер, а то жарко.')).toEqual(['video','cool']);
  expect(deviceRequest('Продолжи видео из Helium на LG')).toEqual(['video']);
  expect(deviceRequest('Включи кондиционер на охлаждение')).toEqual(['cool']);
  for(const q of ['Не '+request,request+' но не сейчас','«'+request+'»','Если жарко, включи кондиционер',
    'Включи кондиционер и не включай видео на телевизоре','Включи кондиционер; echo test',
    'Включи кондиционер и кондиционер','Включи кондиционер?','Включи видео на телевизоре и удали файл',
    'Включи кондиционер\nвыключи кондиционер'])
    expect(deviceRequest(q)).toBe('refuse');
  expect(deviceRequest('Какой кондиционер купить?')).toBeUndefined();
});

function fixture(scenario='',allow='video,cool',gate?:Promise<void>){
  const dir=mkdtempSync(join(tmpdir(),'virtual-actions-'));
  const db=openDatabase(':memory:');
  const sent:string[]=[],answers:string[]=[];
  let next=Promise.withResolvers<string>();
  const sessions=new Sessions(db,{onChange(){},async checkModel(){},turns:{claude:async(options,text)=>{
    sent.push(text);
    options.onDispatching();
    options.onAccepted();
    if(gate) await gate;
    options.onEvent({type:'result',result:'Штатный ответ'});
    return true;
  }},onEvent(_,event){
    if(event.type==='owner_reply'||event.type==='result'){
      const value=event.text??event.result;
      answers.push(value);
      const completed=next;
      setImmediate(()=>completed.resolve(value));
      next=Promise.withResolvers<string>();
    }
  }});
  const config={SECRETARY_FAST_VIRTUAL:'1',SECRETARY_FAST_ALLOW:allow,SECRETARY_FAST_SCENARIO:scenario};
  const restore=Object.keys(config).map(k=>[k,process.env[k]] as const);
  Object.assign(process.env,config);
  try { sessions.load(dir); }
  finally { for(const [k,v] of restore) if(v===undefined) delete process.env[k]; else process.env[k]=v; }
  sessions.setFastMode(true);
  const peer=()=>{};
  const main=sessions.get(1);
  function send(text=request,id=crypto.randomUUID()){
    main.send(text, [], { inputFiles: [], clientMessageId: id, ownerInput: {peer} });
  }
  return {send,peer,main,db,sent,answers,sessions,answer:()=>next.promise,
    [Symbol.dispose](){db.close();rmSync(dir,{recursive:true,force:true});}};
}

test('Голосовое сообщение и повтор до и после результата дают одну квитанцию и один локальный ответ',async()=>{
  using f=fixture();
  const id=crypto.randomUUID();
  const send=()=>f.send('[Голосовое 0:05] '+request,id);
  const result=f.answer();
  send();send();
  expect(f.answers).toHaveLength(0);
  expect(await result).toContain('воспроизведение с позиции Helium подтверждено');
  send();
  expect(f.answers).toHaveLength(1);
  expect(f.answers[0]).toContain('охлаждение подтверждено');
  expect(()=>f.send('Включи кондиционер',id)).toThrow();
  expect(f.sent).toHaveLength(0);
  expect(chatTranscript(f.db,1)).not.toContain('кондиционер');
  expect(JSON.stringify(f.main.eventsForMcp(100,0))).not.toContain('Helium');
  expect(f.db.query('SELECT count(*) FROM chat_replies').values()[0][0]).toBe(1);
});

test('Отказ в праве блокирует весь план, потеря свежести допускает частичный успех',async()=>{
  for(const [scenario,allow] of [['','video'],['stale','cool,video']]){
    using f=fixture(scenario,allow);
    const result=f.answer();
    f.send();
    if(scenario){
      expect(await result).toContain('нет свежих данных');
      expect(await result).toContain('охлаждение подтверждено');
    }else expect(await result).toContain('не разрешён');
    expect(f.sent).toHaveLength(0);
  }
});

for(const mode of ['disconnect','disable','stop']) test('Прерывание до записи — '+mode,async()=>{
  using f=fixture('slow');
  const result=f.answer();
  f.send();
  if(mode==='disconnect') f.main.cancelDevices(f.peer);
  if(mode==='disable') f.sessions.setFastMode(false);
  if(mode==='stop') f.sessions.stop(1);
  expect(await result).toContain('отменено');
  expect(await result).not.toContain('подтверждено');
  expect(f.sent).toHaveLength(0);
});

test('Обычный маршрут после выключения выполняется один раз',async()=>{
  using f=fixture();
  f.sessions.setFastMode(false);
  const result=f.answer(),id=crypto.randomUUID();
  f.send(request,id);f.send(request,id);
  expect(await result).toBe('Штатный ответ');
  expect(f.sent).toHaveLength(1);
  await Bun.sleep(0);
});

test('Память обрабатывает запрос раньше устройств и скрывает текст',async()=>{
  using f=fixture();
  const text='Запомни, что я включаю кондиционер вечером';
  f.send(text);
  expect(f.db.query("SELECT json FROM events WHERE session_id=1 AND json_extract(json,'$.type')='user'").values().join('')).not.toContain('кондиционер');
  expect(f.sent).toHaveLength(0);
});

test('После аварии прерванная запись помечается один раз, повтор не перезапускает действие',async()=>{
  using f=fixture();
  const id=crypto.randomUUID();
  const result=f.answer();
  f.send(request,id);
  await result;
  f.db.run('INSERT INTO pending_device_actions VALUES (?,NULL)',[id]);
  const dir=mkdtempSync(join(tmpdir(),'restart-'));
  try{
    for(let i=0;i<2;i++){
      const loaded=new Sessions(f.db,{turns:{claude:async()=>{throw Error('Повтор');}},onChange(){},onEvent(){},async checkModel(){}});
      loaded.load(dir);
      loaded.get(1).send(request, [], { inputFiles: [], clientMessageId: id, ownerInput: {peer:f.peer} });
    }
    expect(f.db.query("SELECT count(*) FROM events WHERE json LIKE '%прервана перезапуском%'").values()[0][0]).toBe(1);
    expect(f.db.query('SELECT count(*) FROM pending_device_actions').values()[0][0]).toBe(0);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('Отмена от исходного клиента не откатывает уже выполненную часть',async()=>{
  using f=fixture('slow');
  const result=f.answer();
  f.send();
  await Bun.sleep(70);
  f.send('Отмени');
  await result;
  await Bun.sleep(5);
  expect(f.answers).toHaveLength(2);
  expect(f.answers.join(' ')).toContain('охлаждение подтверждено');
  expect(f.answers.join(' ')).toContain('LG — отменено');
  expect(f.sent).toHaveLength(0);
});

test('После голосового перебивания отмена относится к действию, не к задаче агента',async()=>{
  using f=fixture('slow');
  const {VoiceCalls}=await import('./calls');
  const {voiceKnowledge}=await import('./voice-knowledge');
  const calls=new VoiceCalls(f.db,()=>{});
  const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID()};
  calls.start(cmd,f.peer);
  const call=calls.requireActive(cmd,f.peer);
  const spoken:string[]=[];
  const route=voiceKnowledge(calls,f.sessions,cmd,f.peer,text=>spoken.push(text));
  function say(text:string){
    const id=crypto.randomUUID();
    call.turnIds.add(id);
    return route(text,id);
  }
  const done=f.answer();
  expect(say(request)).toBe('');
  await Bun.sleep(70);
  route.cancel();
  expect(await done).toContain('отменено');
  const cancel=f.answer();
  expect(say('Отмени')).toBe('');
  expect(await cancel).toContain('LG — отменено');
  expect(await cancel).toContain('охлаждение подтверждено');
  expect(spoken).toHaveLength(1);
  expect(say('Отмени')).toBeNull();
  calls.close(f.peer);
});

test('Отмена устройства через steer не направляется занятому агенту',async()=>{
  const gate=Promise.withResolvers<void>();
  using f=fixture('slow','video,cool',gate.promise);
  f.send();
  f.send('Сочини сказку');
  await Bun.sleep(0);
  expect(f.main.busy).toBeTrue();
  const result=f.answer();
  f.main.send('Отмени', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:f.peer,steer:true} });
  await result;
  await Bun.sleep(5);
  expect(f.answers.join(' ')).toContain('LG — отменено');
  expect(f.main.queue.length).toBe(0);
  gate.resolve();
  await Bun.sleep(5);
  expect(f.sent).toHaveLength(1);
});

test('Остановка сессии до завершения не запускает отложенную озвучку',async()=>{
  using f=fixture('slow');
  const spoken:string[]=[];
  const result=f.answer();
  f.main.callKnowledge({peer:f.peer},crypto.randomUUID(),crypto.randomUUID(),request,{
    signal:new AbortController().signal,active:()=>true,reply:text=>spoken.push(text),
  });
  f.sessions.stop(1);
  expect(await result).toContain('отменено');
  expect(spoken).toHaveLength(0);
});
