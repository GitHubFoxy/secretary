import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {Sessions} from './sessions';
import {VoiceCalls} from './calls';
import {VoiceContext} from './voice-context';
import {chatTranscript} from './chat';
import {voiceKnowledge,type VoiceActions} from './voice-knowledge';
import {grantDataset,publishKnowledge,revokeKnowledge} from './knowledge';

const question='Какая у меня завтра тренировка?';
const source='Откуда ты это знаешь?';

async function fixture() {
  const home=mkdtempSync(join(tmpdir(),'voice-knowledge-'));
  const db=openDatabase(':memory:');
  const sent:string[]=[], events:any[]=[];
  const sessions=new Sessions(db,{
    turns:{claude:async(options,text)=>{
      sent.push(text);
      options.onSessionId(crypto.randomUUID());
      options.onDispatching();
      options.onAccepted();
      options.onEvent({type:'result',result:'Штатный ответ'});
      return true;
    }},
    onEvent(_session,event){events.push(event);},onChange(){},async checkModel(){},
  });
  sessions.load(home);
  const publisher=await sessions.create({folder:join(home,'publisher'),name:'Ментор',harness:'claude',model:'opus',reasoning:null});
  grantDataset(db,publisher.id,'plan','UTC',['тренировка']);
  publishKnowledge(db,publisher.id,{key:'plan',expected:0,validUntil:new Date(Date.now()+60000).toISOString(),
    entries:[1,2].map(n=>({day:new Date(Date.now()+n*86400000).toISOString().slice(0,10),answer:'PRIVATE PLAN '+n,source:'PRIVATE SOURCE '+n}))});
  sessions.setFastMode(true);
  const calls=new VoiceCalls(db,()=>{});
  const peer=()=>{};
  const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID()};
  calls.start(cmd,peer);
  const active=calls.requireActive(cmd,peer);
  const route=voiceKnowledge(calls,sessions,cmd,peer);
  const ask=(text:string,id=crypto.randomUUID())=>{
    active.turnIds.add(id);
    return route(text,id);
  };
  return {db,sessions,calls,cmd,peer,route,ask,events,sent,main:sessions.get(1),
    [Symbol.dispose](){calls.close(peer);db.close();rmSync(home,{recursive:true,force:true});}};
}

test('В звонке читаются только финалы, один раз, с датой и источником, без выдачи истории агентам',async()=>{
  using f=await fixture();
  const id=crypto.randomUUID();
  expect(f.route(question,id)).toBe('');
  expect(f.ask(question,id)).toContain('PRIVATE PLAN 1');
  expect(f.ask(question,id)).toBe('');
  expect(f.calls.receipt({...f.cmd,clientMessageId:id}).received).toBe(true);
  expect(f.ask('А послезавтра?')).toContain('PRIVATE PLAN 2');
  expect(f.ask(source)).toContain('PRIVATE SOURCE 2');
  expect(f.calls.transcript(f.cmd).messages).toHaveLength(6);
  const voice=new VoiceContext(f.db);
  for(const view of [voice.context(),voice.publicContext(true),voice.resumeContext(),chatTranscript(f.db,1),
    JSON.stringify(f.main.eventsForMcp(100,0))]) {
    expect(view).not.toContain('PRIVATE');
    expect(view).not.toContain(question);
  }
  expect(f.sent).toEqual([]);
  expect(f.ask('Расскажи шутку')).toBeNull();
  expect(f.ask(source)).toBeNull();
});

test('Отключение, отзыв, другая вкладка, новый поток и закрытый звонок не наследуют ответ',async()=>{
  using f=await fixture();
  expect(()=>voiceKnowledge(f.calls,f.sessions,f.cmd,()=>{})).toThrow();
  expect(f.ask(question)).toContain('PRIVATE');
  f.sessions.setFastMode(false);
  f.sessions.setFastMode(true);
  expect(f.ask(source)).toBeNull();
  expect(f.ask(question)).toContain('PRIVATE');
  const route=voiceKnowledge(f.calls,f.sessions,{...f.cmd,streamId:crypto.randomUUID()},f.peer);
  const id=crypto.randomUUID();
  expect(f.ask(question,id)).toBe('');
  expect(route(source,id)).toBeNull();
  revokeKnowledge(f.db,2,'plan');
  const next=crypto.randomUUID();
  f.calls.requireActive(f.cmd,f.peer).turnIds.add(next);
  expect(route(question,next)).toBeNull();
  f.calls.close(f.peer);
  expect(route(question,crypto.randomUUID())).toBe('');
});

test('Голосовое сообщение с подписью и повторы доставки не запускают второй маршрут',async()=>{
  using f=await fixture();
  function note(text:string) {
    const id=crypto.randomUUID();
    for(let i=0;i<2;i++) f.main.send('[Голосовое 0:04] '+text, [], { inputFiles: [], clientMessageId: id, ownerInput: {peer:f.peer} });
  }
  note(question);
  note(source);
  expect(f.events.filter(e=>e.type==='owner_reply').map(e=>e.text)).toHaveLength(2);
  expect(f.sent).toEqual([]);
  expect(f.ask(source)).toBeNull();
  note('Не отвечай\n\n'+question);
  await Bun.sleep(0);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).not.toContain('PRIVATE');
  f.sessions.setFastMode(false);
  note(question);
  await Bun.sleep(0);
  expect(f.sent).toHaveLength(2);
});

test('Отмена обрывает уточнения только своей реплики',async()=>{
  using f=await fixture();
  const id=crypto.randomUUID();
  expect(f.ask(question,id)).toContain('PRIVATE');
  f.route.cancel(id);
  expect(f.ask(source)).toBeNull();
  expect(f.ask(question)).toContain('PRIVATE');
  f.route.cancel(id);
  expect(f.ask(source)).toContain('PRIVATE');
});

for (const input of [question,'Почему небо голубое?','']) test('Память не предлагает прежнюю реплику после «'+input+'»',async()=>{
  using f=await fixture();
  const messages:any[]=[];
  const target=Object.assign(f.calls.target(f.cmd,f.peer),{localReply:(text:string)=>messages.push(text)});
  const send=(text:string)=>f.main.send(text, [], { voice: true, speechTarget: target, inputFiles: [], clientMessageId: crypto.randomUUID(), callId: f.cmd.callId, ownerInput: {peer:f.peer} });
  send('Мой любимый цвет синий');
  await Bun.sleep(0);
  f.ask(input);
  send('Запомни это');
  expect(messages.at(-1)).toContain('Что именно запомнить?');
  expect(messages.at(-1)).not.toContain('синий');
});

test('После смены маршрута только явная ссылка на быстрый ответ возвращает проверенный источник',async()=>{
  using f=await fixture();
  expect(f.ask(question)).toContain('PRIVATE PLAN 1');
  expect(f.ask('Объясни радугу')).toBeNull();
  expect(f.ask(source)).toBeNull();
  const explicit='Назови источник последнего быстрого ответа';
  expect(f.ask(explicit)).toContain('PRIVATE SOURCE 1');
  expect(f.ask('Объясни радугу')).toBeNull();
  revokeKnowledge(f.db,2,'plan');
  expect(f.ask(explicit)).toBeNull();
});

test('Только принятое действие текущего потока может вернуть отложенный ответ',async()=>{
  using f=await fixture();
  const call=f.calls.requireActive(f.cmd,f.peer);
  const spoken:string[]=[];
  const actions:VoiceActions[]=[];
  const sessions={get:()=>({
    callKnowledge(_context:object,_call:string,_id:string,text:string,action?:VoiceActions){
      actions.push(action!);
      if(text==='ошибка') throw Error('ошибка');
      return text==='действие'?'':text==='обычный'?null:'сразу';
    }
  })};
  const open=()=>voiceKnowledge(f.calls,sessions,{...f.cmd,streamId:crypto.randomUUID()},f.peer,text=>spoken.push(text));
  const first=open();
  function ask(text:string){
    const id=crypto.randomUUID();
    call.turnIds.add(id);
    return first(text,id);
  }
  expect(ask('обычный')).toBeNull();
  expect(actions[0].active()).toBe(false);
  expect(ask('ответ')).toBe('сразу');
  expect(actions[1].active()).toBe(false);
  expect(()=>ask('ошибка')).toThrow();
  expect(actions[2].signal.aborted).toBe(true);
  const id=crypto.randomUUID();
  call.turnIds.add(id);
  expect(first('действие',id)).toBe('');
  first('действие',id);
  expect(actions).toHaveLength(4);
  expect(actions[3].active()).toBe(true);
  const second=open();
  expect(actions[3].signal.aborted).toBe(true);
  first.close();
  for(const action of actions) action.reply('Поздний ответ');
  expect(spoken).toEqual([]);
  const next=crypto.randomUUID();
  call.turnIds.add(next);
  second('действие',next);
  actions[4].reply('Новый ответ');
  expect(spoken).toEqual(['Новый ответ']);
  second.close();
});
