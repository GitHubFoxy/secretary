import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { openDatabase } from './database';
import { serveMcp, createDispatcher } from './mcp';
import { LiveChat } from './live-chat';
import { Sessions } from './sessions';
import { VoiceTools } from './voice-tools';
import type { Turn, TurnOptions } from './harness';

function fixture(db = openDatabase(':memory:'), callId = 'original') {
  const turns:{options:TurnOptions; text:string; finish:(answer:string)=>void}[] = [];
  const adapter: Turn = (options,text)=>new Promise(resolve=>{
    turns.push({options,text,finish(answer){options.onEvent({type:'result',result:answer}); resolve(true);}});
    options.stop.addEventListener('abort',()=>resolve(false),{once:true});
  });
  const sessions = new Sessions(db,{
    turns:{claude:adapter},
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
  },text=>display.push(text),callId);
  return {tools,turns,display,sessions,db,adapter,server,async close(){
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
    expect(await receipt()).toContain('Пока не вижу подтверждения отправки');
    const req = f.tools.suggest('Отправь тестовое сообщение специалисту №'+target.id)!;
    expect(req.name).toBe('send');
    for (const phrase of ['Ты отправил?', 'А ты уже отправила сообщение?', 'Письмо дошло?', 'Проверь, доставлено ли сообщение'])
      expect(f.tools.suggest(phrase)?.name).toBe('delivery');
    expect(f.tools.suggest('Я отправил сообщение')).toBeUndefined();
    expect(f.tools.suggest('Передай №'+target.id+' что я отправил письмо')?.name).toBe('send');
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
    const other = fixture(Database.deserialize(f.db.serialize()), 'other');
    try {
      for (const args of [{},{id:target.id}])
        expect(await other.tools.execute(crypto.randomUUID(),'delivery',args)).toContain('Пока не вижу подтверждения отправки');
      expect(await other.tools.execute(key,req.name,req.args)).toContain('Пока не вижу подтверждения отправки');
      expect(other.turns).toHaveLength(0);
    } finally { await other.close(); }
    const previous = fixture(Database.deserialize(f.db.serialize()));
    try {
      expect(await previous.tools.execute(crypto.randomUUID(),'delivery',{})).toContain('не выполнено');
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

test('имя адресата совпадает целиком, включая знаки в имени', async()=>{
  const f = fixture();
  try {
    const create = (name:string)=>f.sessions.create({harness:'claude',folder:'/tmp',name,model:'opus',reasoning:null,parentId:1});
    const bot = await create('Бот');
    const qa = await create('QA (ПК)');
    for (const phrase of ['Напиши про работу', 'Напиши Ботаник', 'Передай Бот2', 'Передай QA ПК'])
      expect(f.tools.suggest(phrase)).toBeUndefined();
    expect(f.tools.suggest('Передай бОТ, проверь работу')?.args.id).toBe(bot.id);
    expect(f.tools.suggest('Напиши «QA (ПК)»')?.args.id).toBe(qa.id);
  } finally { await f.close(); }
});

test('явный номер нельзя заменить именем другого специалиста', async()=>{
  const f = fixture();
  try {
    const create = (name:string)=>f.sessions.create({harness:'claude',folder:'/tmp',name,model:'opus',reasoning:null,parentId:1});
    const mentor = await create('Наставник');
    const other = await create('Редактор');
    for (const text of ['Передай №999 Наставник', 'Напиши #'+other.id+' Наставник', 'Передай №'+mentor.id+' и №999']) {
      expect(f.tools.suggest(text)).toEqual({name:'send',args:{message:text}});
    }
    expect(f.tools.suggest('Передай №'+mentor.id+' Наставник')?.args.id).toBe(mentor.id);
    expect(f.tools.suggest('Передай Наставник')?.args.id).toBe(mentor.id);
    for (const phrase of ['№'+mentor.id+' ты отправил?', 'Ты отправил специалисту №'+mentor.id+'?'])
      expect(f.tools.suggest(phrase)).toMatchObject({name:'delivery',args:{id:mentor.id}});
    for (const phrase of ['№99 ты отправил?', '№'+mentor.id+' и №'+other.id+' ты отправил?'])
      expect(f.tools.suggest(phrase)).toMatchObject({name:'delivery',args:{},requiresTarget:true});
    expect(f.tools.suggest('Ты отправил №999 Наставник?')).toMatchObject({name:'delivery',args:{},requiresTarget:true});
  } finally { await f.close(); }
});

test('расписание из звонка не принимает скрытый тред',async()=>{
  const f = fixture();
  try {
    const s = await f.sessions.create({harness:'claude',folder:'/tmp',model:'opus',reasoning:null,parentId:1});
    const args = {session_id:s.id,message:'проверка',cron:'0 9 * * *'};
    s.setHidden(true);
    await expect(f.tools.execute('hidden','schedule_add',args)).rejects.toThrow();
    expect(f.sessions.schedules.list([s.id])).toHaveLength(0);
    s.setHidden(false);
    await f.tools.execute('shown','schedule_add',args);
    expect(f.sessions.schedules.list([s.id])).toHaveLength(1);
  } finally { await f.close(); }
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

test('#578 auto_skill требует текст до регистрации ID и использует только сводку звонка',async()=>{
  const f = fixture();
  try {
    const {facts} = f.sessions;
    const target = {id:1,scope:facts.view(1).scope};
    facts.decide({...target,action:'enable',revision:0,version:0});
    const summary = (id:string)=>`Сводка выполненных за вчера\n${id} | готово | 2026-05-10T09:00Z | –`;
    const parent = f.sessions.get(1);
    const correction = 'Считай только готовые по дате завершения, без даты уточняй, по номеру, сверь номера и количество';
    const auto = {v:1,basis:'completed_at',state:'done_only',missing:'ask',order:'by_id',check:'count_and_ids'};
    const prompts:string[] = [];
    const chat = Promise.withResolvers<string>();
    f.adapter.isolatedSummary = async (options,text) => {
      options.onDispatching();
      options.onAccepted();
      prompts.push(options.systemPrompt);
      if (text === correction) {
        const response = await fetch(f.server.url+'mcp/1',{
          method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+options.mcpToken},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'skill_propose',arguments:{auto}}}),
        });
        const {result} = await response.json() as any;
        if (result.isError) throw new Error('Предложение отклонено');
      }
      return text === summary('CHAT') ? chat.promise : 'Готово';
    };
    const send = (text:string) => parent.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
    for (const text of [summary('A'),correction,summary('B'),correction]) {
      send(text);
      while (parent.busy) await Bun.sleep(0);
    }
    facts.decide({...target,action:'approve',revision:2,version:1});
    send(summary('CHAT'));
    expect(parent.inPilot).toBe(true);
    expect(prompts.at(-1)).toContain('уточни даты по ID');
    expect(prompts.at(-1)).not.toContain('CHAT');
    expect(prompts.at(-1)).not.toContain('Контроль Host');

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
    expect(f.display[0]).not.toContain('CHAT');
    expect(message).not.toContain('CHAT');
    expect(prompts.join('')).not.toContain('VOICE');
    expect(parent.acceptedItem?.text).toBe(summary('CHAT'));
    chat.resolve('Итог чата');
    while (parent.busy) await Bun.sleep(0);
    expect(JSON.stringify(parent.events())).not.toContain('VOICE');
    expect(await run(args)).toContain('Повтор исключён');
    expect(f.display).toHaveLength(1);
  } finally { await f.close(); }
});

test('голосовой диспетчер перепроверяет видимость расписания при удалении',async()=>{
  const f = fixture();
  try {
    const s = await f.sessions.create({harness:'claude',folder:'/tmp',model:'opus',reasoning:null,parentId:1});
    const dispatcher = createDispatcher(f.sessions);
    const add = (session_id:number)=>dispatcher.execute('schedule_add',{session_id,message:'проверка',cron:'0 9 * * *'});
    const {id} = await add(s.id);
    const own = await add(1);
    const ids = async()=> (await dispatcher.execute('schedule_list',{})).map((row:{id:number})=>row.id);
    expect(await ids()).toEqual([id,own.id]);
    s.setHidden(true);
    expect(await ids()).toEqual([own.id]);
    await expect(dispatcher.execute('schedule_remove',{id})).rejects.toThrow('Расписание не найдено');
    await expect(add(s.id)).rejects.toThrow();
    expect(f.sessions.schedules.list([s.id]).map(r=>r.id)).toEqual([id]);
    s.setHidden(false);
    await dispatcher.execute('schedule_remove',{id});
    expect(await ids()).toEqual([own.id]);
  } finally {await f.close();}
});

for (const stage of ['before','queued','accepted','cancelled']) {
  test('потерянный ответ диспетчера после send, этап ' + stage, async () => {
    const f = fixture();
    try {
      const target = await f.sessions.create({harness:'claude',folder:'/tmp',name:'Тест',model:'opus',reasoning:null,parentId:1});
      const local = createDispatcher(f.sessions, {port:0,listModels:async()=>[]});
      let attempts = 0;
      const tools = new VoiceTools(f.db, new LiveChat(f.sessions,f.db), {
        schemas: () => local.schemas(),
        async execute(name,args) {
          attempts++;
          if (stage !== 'before') {
            await local.execute(name,args);
            if (stage === 'accepted') {
              f.turns[0].options.onDispatching();
              f.turns[0].options.onAccepted();
            }
            if (stage === 'cancelled') {
              f.sessions.stop(target.id);
              await Bun.sleep(0);
            }
          }
          throw new Error('утерян ответ');
        },
      }, () => {});
      const key = crypto.randomUUID();
      const send = () => tools.execute(key,'send',{id:target.id,message:'проверка'});
      const expected = stage === 'before' ? 'Нет подтверждения' : stage === 'accepted' ? 'принял сообщение'
        : stage === 'cancelled' ? 'отменено' : 'в очереди';
      expect(await send()).toContain(expected);
      expect(await send()).toContain(expected);
      expect(await tools.execute(crypto.randomUUID(),'delivery',{})).toContain(expected);
      expect(attempts).toBe(1);
      expect(f.turns).toHaveLength(stage === 'before' ? 0 : 1);
    } finally { await f.close(); }
  });
}

test('видимость голосовой квитанции до возврата диспетчера', async () => {
  const f = fixture();
  try {
    const target = await f.sessions.create({harness:'claude',folder:'/tmp',name:'Тест',model:'opus',reasoning:null,parentId:1});
    const local = createDispatcher(f.sessions, {port:0,listModels:async()=>[]});
    let observed = '';
    const tools: VoiceTools = new VoiceTools(f.db, new LiveChat(f.sessions,f.db), {
      schemas: () => local.schemas(),
      async execute(name,args) {
        await local.execute(name,args);
        observed = await tools.execute('check','delivery',{});
        throw new Error('утерян ответ');
      },
    }, () => {});
    const response = await tools.execute('send','send',{id:target.id,message:'проверка'});
    expect(response).toContain('в очереди');
    expect(observed).toContain('в очереди');
    expect(f.turns).toHaveLength(1);
  } finally { await f.close(); }
});

test('отказ записи голосовой квитанции откатывает постановку в очередь', async () => {
  const f = fixture();
  try {
    const target = await f.sessions.create({harness:'claude',folder:'/tmp',name:'Тест',model:'opus',reasoning:null,parentId:1});
    f.db.exec("CREATE TRIGGER broken BEFORE UPDATE OF status ON voice_operations WHEN NEW.status='queued' BEGIN SELECT RAISE(ABORT,'broken'); END");
    const result = await f.tools.execute('send','send',{id:target.id,message:'проверка'});
    expect(result).toContain('Нет подтверждения');
    expect(f.turns).toHaveLength(0);
    expect(target.queue.list()).toHaveLength(0);
    expect(f.db.query('SELECT count(*) AS n FROM message_receipts').get()).toEqual({n:0});
  } finally { await f.close(); }
});
