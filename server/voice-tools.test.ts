import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { openDatabase } from './database';
import { serveMcp, createDispatcher } from './mcp';
import { LiveChat } from './live-chat';
import { Sessions } from './sessions';
import { VoiceTools } from './voice-tools';
import type { TurnOptions } from './harness';

function fixture(db = openDatabase(':memory:')) {
  const turns:{options:TurnOptions; text:string; finish:(answer:string)=>void}[] = [];
  const sessions = new Sessions(db,{
    turns:{claude:(options,text)=>new Promise(resolve=>{
      turns.push({options,text,finish(answer){options.onEvent({type:'result',result:answer}); resolve(true);}});
      options.stop.addEventListener('abort',()=>resolve(false),{once:true});
    })},
    checkModel:async()=>{},onEvent(){},onChange(){},
  });
  sessions.load('/tmp');
  const config = {port:0,listModels:async()=>[]};
  const server = serveMcp(sessions,config);
  const local = createDispatcher(sessions,config);
  const chat = new LiveChat(sessions,db);
  const display:string[] = [];
  const tools = new VoiceTools(db,chat,{
    schemas:()=>local.schemas(),
    async execute(name,args) {
      const response = await fetch(server.url+'mcp/1',{
        method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+sessions.get(1).context.mcpToken},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
      });
      const {result} = await response.json() as any;
      if (result.isError) throw new Error('Отказ MCP');
      return JSON.parse(result.content[0].text);
    },
  },text=>display.push(text));
  return {tools,turns,display,sessions,db,async close(){
    server.stop(true);
    sessions.stop(1);
    await Bun.sleep(0);
    db.close();
  }};
}

test('#543: голосовой запрос напрямую тестовому специалисту через HTTP MCP и проверка квитанции',async()=>{
  const f = fixture();
  try {
    const target = await f.sessions.create({harness:'claude',folder:'/tmp',name:'Тестовый наставник',model:'opus',reasoning:null,parentId:1});
    const receipt = ()=>f.tools.execute(crypto.randomUUID(),'delivery',{});
    expect(await receipt()).toContain('Нет квитанции');
    const req = f.tools.suggest('Отправь тестовое сообщение специалисту №'+target.id)!;
    expect(req.name).toBe('send');
    expect(f.tools.suggest('Ты отправил?')?.name).toBe('delivery');
    const key = crypto.randomUUID();
    const send = ()=>f.tools.execute(key,req.name,req.args);
    await Promise.all([send(),send()]);
    expect(f.turns).toHaveLength(1);
    expect(f.turns[0].text).toContain('тестовое сообщение');
    expect(await receipt()).toContain('очереди');
    const turn = f.turns[0];
    turn.options.onDispatching();
    turn.options.onAccepted();
    expect(await receipt()).toContain('принял сообщение');
    expect(await send()).toContain('принял сообщение');
    turn.finish('Блокер: у меня нет доступа к адресату.');
    await Bun.sleep(0);
    expect(await receipt()).toContain('не выполнено');
    const previous = fixture(Database.deserialize(f.db.serialize()));
    try {
      expect(await previous.tools.execute(key,req.name,req.args)).toContain('не выполнено');
      expect(previous.turns).toHaveLength(0);
      await expect(previous.tools.execute(key,'send',{id:target.id,message:'подмена'})).rejects.toThrow();
    } finally { await previous.close(); }
    const forbidden = await f.sessions.create({harness:'claude',folder:'/tmp',model:'opus',reasoning:null,parentId:target.id});
    const count = f.turns.length;
    expect(await f.tools.execute(crypto.randomUUID(),'send',{id:forbidden.id,message:'Не отправлять'})).toContain('не отправлено');
    expect(await receipt()).toContain('не отправлено');
    expect(f.turns).toHaveLength(count);
    expect(await f.tools.execute(crypto.randomUUID(),'delivery',{id:target.id})).toContain('не выполнено');
  } finally { await f.close(); }
});

test('приватные результаты доступны только на экране, без сырых событий или секретных инструментов',async()=>{
  const f = fixture();
  try {
    const names = f.tools.schemas().map(s=>s.name);
    for (const name of ['request_secret','sudo_run','publish_html']) expect(names).not.toContain(name);
    await expect(f.tools.execute('raw','read',{id:1,raw:true})).rejects.toThrow();
    const response = await f.tools.execute('list','list',{});
    expect(f.display[0]).toContain('sessions');
    expect(response).not.toContain('sessions');
  } finally {await f.close();}
});

test('формы звонка поддерживают все доступные схемы MCP, включая камеру, без запрещённых полей',async()=>{
  const {availableTools,fieldsFor,toolDecision} = await import('../web/src/live-tools.js');
  const f = fixture();
  try {
    const tools = new VoiceTools(f.db,new LiveChat(f.sessions,f.db),
      createDispatcher(f.sessions,{cameraFrame:async()=>'/tmp/frame'}),()=>{});
    const schemas = tools.schemas();
    const skill = schemas.find(t=>t.name==='auto_skill')!;
    expect(skill.inputSchema).toMatchObject({
      required:['text'],properties:{text:{type:'string',minLength:1,maxLength:16000}},
    });
    expect(toolDecision(skill,fieldsFor(skill),{},[])).toBeNull();
    expect(schemas.map(s=>s.name)).toContain('camera_frame');
    expect(availableTools(schemas)).toEqual(schemas);
    const send = schemas.find(t=>t.name==='send')!;
    expect(fieldsFor(send).map(field=>field.key).sort()).toEqual(['id','message']);
    const read = schemas.find(t=>t.name==='read')!;
    expect(fieldsFor(read).some(field=>field.key==='raw')).toBeFalse();
    const delivery = schemas.find(t=>t.name==='delivery')!;
    expect(toolDecision(delivery,fieldsFor(delivery),{},[])).toEqual({action:'tool',name:'delivery',args:{}});
  } finally {await f.close();}
});

test('голосовой поиск показывает память только на устройстве, без передачи фактов провайдеру',async()=>{
  const f = fixture();
  try {
    const { Memory } = await import('./memory');
    const { facts } = f.sessions;
    const { scope } = facts.view(1);
    facts.save({id:1,scope,key:'альбом',value:'PRIVATE_MARKER',version:0},new Memory('/nonexistent'));
    const voice = new VoiceTools(f.db,new LiveChat(f.sessions,f.db),createDispatcher(f.sessions),t=>f.display.push(t));
    const suggestion = voice.suggest('Найди в памяти альбом')!;
    expect(suggestion.name).toBe('memory_search');
    const message = await voice.execute(crypto.randomUUID(),suggestion.name,suggestion.args);
    expect(f.display.join('')).toContain('PRIVATE_MARKER');
    expect(message).not.toContain('PRIVATE_MARKER');
    expect(await voice.execute(crypto.randomUUID(),'auto_skill',{text:'Сводка выполненных за вчера'})).toContain('Нет подходящего');
  } finally { await f.close(); }
});

test('auto_skill требует текст до регистрации ID и использует только сводку звонка',async()=>{
  const f = fixture();
  try {
    const {facts} = f.sessions;
    const target = {id:1,scope:facts.view(1).scope};
    facts.decide({...target,action:'enable',revision:0,version:0});
    const summary = (id:string)=>`Сводка выполненных за вчера\n${id} | готово | 2026-05-10T09:00Z | –`;
    for (const id of ['A','B']) {
      facts.skills.finish(summary(id));
      facts.skills.finish('Считай только готовые по дате завершения, без даты уточняй, по номеру, сверь номера и количество');
    }
    facts.decide({...target,action:'approve',revision:2,version:1});
    const parent = f.sessions.get(1);
    parent.send(summary('CHAT'),[],false,false,undefined,[],crypto.randomUUID(),undefined,false,true);
    f.turns[0].options.onDispatching();
    f.turns[0].options.onAccepted();
    expect(parent.currentSkill()?.control.ask).toEqual(['CHAT']);

    const voice = new VoiceTools(f.db,new LiveChat(f.sessions,f.db),createDispatcher(f.sessions),t=>f.display.push(t));
    const key = crypto.randomUUID();
    const run = (args:Record<string,unknown>)=>voice.execute(key,'auto_skill',args);
    await expect(run({text:summary('VOICE'),id:1})).rejects.toThrow();
    await expect(voice.execute(key,'autoSkillDecision',{action:'approve'})).rejects.toThrow();
    for (const args of [{},{text:null},{text:42},{text:''},{text:'  '},{text:'x'.repeat(16001)}])
      await expect(run(args)).rejects.toThrow();
    expect(f.display).toHaveLength(0);
    const args = {text:summary('VOICE')};
    const message = await run(args);
    expect(message).not.toContain('VOICE');
    expect(JSON.parse(f.display[0]).control.ask).toEqual(['VOICE']);
    expect(await run(args)).toContain('Повтор исключён');
    expect(f.display).toHaveLength(1);
  } finally { await f.close(); }
});
