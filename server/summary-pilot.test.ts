import { Database } from 'bun:sqlite';
import { spyOn, expect, test } from 'bun:test';
import { openDatabase, writeEvent } from './database';
import { Memory } from './memory';
import { Sessions } from './sessions';
import { serveMcp } from './mcp';
import { chatPage, chatTranscript } from './chat';
import { VoiceContext } from './voice-context';
import type { SummaryTurn, Turn } from './harness';

const correction = 'Считай только готовые по дате завершения, без даты уточняй, по номеру, сверь номера и количество';
const auto = {v:1,basis:'completed_at',state:'done_only',missing:'ask',order:'by_id',check:'count_and_ids'};
const task = (id:string) => 'Сводка выполненных за вчера\n' + id + ' | готово | 2026-05-10T09:00Z | –';

function fixture(supported = true, model?: SummaryTurn) {
  const db = openDatabase(':memory:');
  const normal:string[] = [];
  const normalPrompts:string[] = [];
  const adapter: Turn = async (options,text) => {
    normal.push(text);
    normalPrompts.push(options.systemPrompt ?? '');
    options.onDispatching();
    options.onAccepted();
    options.onEvent({type:'result',result:'Обычный ответ'});
    return true;
  };
  type Call = {options:Parameters<SummaryTurn>[0]; text:string; resolve:(text:string)=>void; reject:(reason:Error)=>void};
  const calls:Call[] = [];
  if (supported) adapter.isolatedSummary = (options,text) => new Promise((resolve,reject) => {
    calls.push({options,text,resolve,reject});
  });
  if (model) adapter.isolatedSummary = model;
  const sessions = new Sessions(db,{turns:{claude:adapter},onEvent(){},onChange(){},checkModel:async()=>{}});
  sessions.load('/nonexistent');
  const server = serveMcp(sessions,{port:0,root:'/nonexistent',listModels:async()=>[]});
  const parent = sessions.get(1);
  const skills = sessions.facts.skills;
  skills.decide('enable',0,0);
  const send = (text:string, id = crypto.randomUUID(), voice = false, immediate = false, owner = true) =>
    parent.send(text, [], { immediate, voice, inputFiles: [], clientMessageId: id, ownerInput: owner });
  const begin = (text:string, accept = true) => {
    const count = calls.length;
    send(text);
    expect(calls.length).toBe(count + 1);
    const call = calls.at(-1)!;
    call.options.onDispatching();
    if (accept) call.options.onAccepted();
    return call;
  };
  const finish = async (call:Call,answer = 'Не понял') => {
    call.resolve(answer);
    await Bun.sleep(0);
    expect(parent.busy).toBe(false);
  };
  const headers = (token:string) => ({authorization:'Bearer '+token,'content-type':'application/json'});
  const rpc = async (token:string, name?:string, args:unknown = {auto}) => {
    const response = await fetch(server.url+'mcp/1',{method:'POST',headers:headers(token),
      body:JSON.stringify({id:1,method:name ? 'tools/call' : 'tools/list',params:{name,arguments:args}})});
    if (response.status !== 200) return {status:response.status};
    return (await response.json() as any).result;
  };
  return {sessions,db,server,parent,skills,normal,normalPrompts,adapter,calls,send,begin,finish,rpc,headers,
    [Symbol.dispose]() {server.stop(true); db.close();}};
}

test('две пары с «Не понял» без MCP не создают сигнал, включая первый пример', async () => {
  using f = fixture();
  for (const id of ['A','B','C']) {
    await f.finish(f.begin(task(id)));
    const fix = f.begin(correction);
    if (id === 'C') expect((await f.rpc(fix.options.mcpToken,'skill_propose')).isError).toBeFalsy();
    await f.finish(fix);
    expect(f.skills.view().versions).toHaveLength(0);
  }
});

test('HTTP MCP на принятой поправке, изоляция от обычного чата и отдельное одобрение', async () => {
  using f = fixture();
  const previous = f.parent.context.mcpToken!;
  f.send('Посторонняя история');
  await Bun.sleep(0);
  expect((await f.rpc(previous)).status).toBe(401);
  const ordinary = f.parent.context.mcpToken!;
  expect((await f.rpc(ordinary,'skill_propose',{auto,name:'x',content:'x',reason:'x'})).isError).toBe(true);
  for (const id of ['A','B']) {
    const input = f.begin(task(id));
    const token = input.options.mcpToken;
    expect(token).not.toBe(ordinary);
    expect(input.options).not.toHaveProperty('folder');
    expect(input.options).not.toHaveProperty('resumeId');
    expect(input.options.systemPrompt).not.toContain('Посторонняя');
    expect((await f.rpc(token)).tools).toEqual([]);
    expect((await f.rpc(ordinary)).status).toBe(401);
    expect((await f.rpc(token,'skill_propose')).isError).toBe(true);
    await f.finish(input,'Ответ '+id);
    const fix = f.begin(correction,false);
    const current = fix.options.mcpToken;
    expect(fix.options.systemPrompt).toContain('Ответ '+id);
    expect(fix.options.systemPrompt).not.toContain('Посторонняя');
    expect((await f.rpc(token)).status).toBe(401);
    const listed = (await f.rpc(current)).tools;
    expect(listed.map((s:any)=>s.name)).toEqual(['skill_propose']);
    expect(listed[0].inputSchema).toMatchObject({additionalProperties:false,required:['auto'],properties:{auto:{additionalProperties:false}}});
    expect((await f.rpc(current,'skill_propose')).isError).toBe(true);
    fix.options.onAccepted();
    for (const name of ['send','memory_search','recall','reply_to_user','auto_skill','autoSkillDecision'])
      expect((await f.rpc(current,name)).isError).toBe(true);
    expect((await f.rpc(current,'skill_propose',{name:'manual',content:'x',reason:'x'})).isError).toBe(true);
    for (let i=0;i<2;i++) expect((await f.rpc(current,'skill_propose')).isError).toBeFalsy();
    expect(f.skills.view().versions).toHaveLength(0);
    await f.finish(fix,'Поправка принята');
    expect((await f.rpc(current)).status).toBe(401);
  }
  expect(f.skills.view().versions).toMatchObject([{state:'pending',missing:'ask'}]);
  expect(f.skills.run(task('C'))).toBeNull();
  f.skills.decide('approve',1,2);
  const next = f.begin(task('C'));
  expect(next.options.systemPrompt).toContain('уточни даты');
  expect(next.text).toBe(task('C'));
  await f.finish(next);
  expect(chatTranscript(f.db,1)).not.toContain('Поправка принята');
  expect(new VoiceContext(f.db).context()).not.toContain('Поправка принята');
  expect(JSON.stringify(f.parent.events())).not.toContain('Контроль Host');
  expect(f.normal).toHaveLength(1);
});

test('конфликт, прерывание, ошибка адаптера и запоздалый MCP не фиксируют кандидата', async () => {
  using f = fixture();
  for (const mode of ['conflict','interrupt','error','late','valid']) {
    await f.finish(f.begin(task(mode)));
    const call = f.begin(correction);
    const token = call.options.mcpToken;
    if (mode !== 'late') expect((await f.rpc(token,'skill_propose')).isError).toBeFalsy();
    if (mode === 'conflict') {
      expect((await f.rpc(token,'skill_propose',{auto:{...auto,missing:'separate'}})).isError).toBe(true);
      expect((await f.rpc(token,'skill_propose')).isError).toBe(true);
    }
    if (mode === 'interrupt') {
      f.parent.interrupt();
      expect((await f.rpc(token)).status).toBe(401);
    }
    if (mode === 'late') {
      let stream!:ReadableStreamDefaultController;
      const body = new ReadableStream({start(controller){stream=controller;}});
      const result = f.server.fetch(new Request(f.server.url+'mcp/1',{method:'POST',body,headers:{...f.headers(token),host:f.server.url.host}}));
      await f.finish(call);
      stream.enqueue(Buffer.from(JSON.stringify({id:1,method:'tools/call',params:{name:'skill_propose',arguments:{auto}}})));
      stream.close();
      expect((await result).status).toBe(401);
    } else if (mode === 'error') {
      call.reject(new Error('Ошибка стенда'));
      await Bun.sleep(0);
    } else await f.finish(call);
    expect(f.skills.view().versions).toHaveLength(0);
  }
});

test('неподдерживаемый адаптер, голос, immediate, иной источник и повтор квитанции не обучают', async () => {
  for (const supported of [false,true]) {
    using f = fixture(supported);
    for (const [voice,immediate,owner] of [[true,false,true],[false,true,true],[false,false,false]] as const) {
      const id = crypto.randomUUID();
      f.send(task('A'),id,voice,immediate,owner);
      await Bun.sleep(0);
      f.send(task('A'),id,voice,immediate,owner);
      f.send(correction);
      await Bun.sleep(0);
    }
    if (!supported) {
      f.send(task('B'));
      await Bun.sleep(0);
      f.send(correction);
      await Bun.sleep(0);
    } else {
      await f.finish(f.begin(task('C')));
      f.send(correction,crypto.randomUUID(),true);
      await Bun.sleep(0);
      f.send(correction);
      await Bun.sleep(0);
    }
    expect(f.calls).toHaveLength(supported ? 1 : 0);
    expect(f.skills.view().versions).toEqual([]);
    expect((await f.rpc(f.parent.context.mcpToken!,'skill_propose')).isError).toBe(true);
  }
});

test('сценарный адаптер делает HTTP-вызов на поправке и не видит обычных инструментов экспериментального режима', async () => {
  const results:unknown[] = [];
  const model:SummaryTurn = async (options,text) => {
    options.onDispatching();
    options.onAccepted();
    if (text === correction) {
      const result = await f.rpc(options.mcpToken,'skill_propose',{auto});
      results.push(result.content[0].text);
    }
    return 'Готово';
  };
  using f = fixture(true,model);
  f.sessions.setExperimentalMode(true);
  for (const text of [task('X'),correction,task('Y'),correction]) {
    f.send(text);
    while (f.parent.busy) await Bun.sleep(0);
  }
  expect(results).toEqual(['{"accepted":true}','{"accepted":true}']);
  expect(f.normal).toHaveLength(0);
  expect(f.skills.view().versions).toMatchObject([{state:'pending',missing:'ask'}]);
});

test('принятие во время разбора тела не легализует ранний запрос. Отзыв до ответа закрывает доступ', async () => {
  using f = fixture();
  await f.finish(f.begin(task('A')));
  const fix = f.begin(correction,false);
  const token = fix.options.mcpToken;
  let stream!:ReadableStreamDefaultController;
  const body = new ReadableStream({start(controller){stream=controller;}});
  const result = f.server.fetch(new Request(f.server.url+'mcp/1',{method:'POST',body,headers:{...f.headers(token),host:f.server.url.host}}));
  fix.options.onAccepted();
  stream.enqueue(Buffer.from(JSON.stringify({id:1,method:'tools/call',params:{name:'skill_propose',arguments:{auto}}})));
  stream.close();
  expect((await (await result).json() as any).result.isError).toBe(true);
  f.skills.decide('disable',0,1);
  expect((await f.rpc(token,'skill_propose')).isError).toBe(true);
  await f.finish(fix,'Поздний ответ');
  expect(JSON.stringify(f.parent.events())).not.toContain('Поздний ответ');
  expect(f.skills.view().versions).toEqual([]);
});

test('сбой записи автонавыка не блокирует следующий ход Secretary', async () => {
  using f = fixture();
  for (const id of ['A','B']) {
    await f.finish(f.begin(task(id)), 'Ответ '+id);
    const fix = f.begin(correction);
    expect((await f.rpc(fix.options.mcpToken,'skill_propose')).isError).toBeFalsy();
    if (id === 'A') {
      await f.finish(fix,'Поправка принята');
      continue;
    }
    f.db.exec("CREATE TRIGGER broken BEFORE INSERT ON summary_versions BEGIN SELECT RAISE(ABORT,'disk'); END");
    const errors = spyOn(console,'error').mockImplementation(()=>{});
    try {
      f.send('следом');
      await f.finish(fix,'Поправка принята');
      expect(errors).toHaveBeenCalledWith('Не удалось сохранить результат обучения автонавыка');
    } finally { errors.mockRestore(); }
  }
  expect(f.normal).toHaveLength(1);
  expect(f.normal[0]).toContain('следом');
  expect(f.parent.info.status).toBe('idle');
  expect(f.db.query('SELECT count(*) AS n FROM pending_messages').get()).toEqual({n:0});
  expect(f.skills.view().versions).toEqual([]);
});

test('recall исключает сводку и ответ до ограничения выдачи, история владельца сохраняет оба', async () => {
  using f = fixture();
  f.send('ОбщийМаяк обычная переписка');
  await Bun.sleep(0);
  await f.finish(f.begin(task('PilotInput')), 'PilotAnswer');
  await f.finish(f.begin(correction), 'PilotCorrection');
  const owner = JSON.stringify(chatPage(f.db,1).messages);
  expect(owner).toContain('PilotInput');
  expect(owner).toContain('PilotAnswer');
  expect(owner).toContain('PilotCorrection');
  const voice = new VoiceContext(f.db);
  for (const context of [chatTranscript(f.db,1), voice.context(), voice.publicContext(), voice.resumeContext()])
    expect(context).not.toMatch(/PilotInput|PilotAnswer|PilotCorrection|без даты уточняй/);
  for (let i=0; i<10; i++) writeEvent(f.db,1,{type:'result',summaryPilot:true,result:'ОбщийМаяк'});
  const search = async (query:string) => {
    const result = await f.rpc(f.parent.context.mcpToken!, 'recall', {query});
    return JSON.parse(result.content[0].text);
  };
  expect(await search('PilotInput')).toEqual([]);
  expect(await search('PilotAnswer')).toEqual([]);
  expect(await search('PilotCorrection')).toEqual([]);
  expect(await search('уточняй')).toEqual([]);
  expect((await search('ОбщийМаяк')).map((row:any)=>row.text)).toEqual(['ОбщийМаяк обычная переписка']);
});

test('read исключает события пилота до LIMIT, включая raw, и сохраняет порядок обычных событий', async () => {
  using f = fixture();
  await f.finish(f.begin(task('PilotInput')), 'PilotAnswer');
  const read = async (raw:boolean, limit:number) => {
    const result = await f.rpc(f.parent.context.mcpToken!, 'read', {id:1,raw,limit});
    return JSON.parse(result.content[0].text);
  };
  for (const raw of [false,true]) {
    const history = JSON.stringify(await read(raw,100));
    expect(history).not.toContain('PilotInput');
    expect(history).not.toContain('PilotAnswer');
  }
  writeEvent(f.db,1,{type:'result',result:'первый'});
  writeEvent(f.db,1,{type:'result',summaryPilot:true,result:'скрытый'});
  writeEvent(f.db,1,{type:'result',result:'второй'});
  expect((await read(true,2)).map((e:any)=>e.result)).toEqual(['первый','второй']);
});

const markdown = new Memory('/nonexistent');

function saveFact(f: ReturnType<typeof fixture>, id = 1) {
  const facts = f.sessions.facts;
  const fact = {id, scope:facts.view(id).scope, key:'метка', value:'PRIVATE', version:0};
  facts.save(fact, markdown);
  return {...fact, version:facts.view(id).facts[0].version};
}

test.each(['забывание','изменение'])('%s факта закрывает доступ поправки к прежней задаче и ответу', async action => {
  using f = fixture();
  const fact = saveFact(f);
  await f.finish(f.begin(task('PRIVATE-TASK')), 'PRIVATE-ANSWER');
  if (action === 'забывание') f.sessions.facts.forget(fact);
  else f.sessions.facts.save({...fact, value:'новое'}, markdown);
  f.send(correction);
  await Bun.sleep(0);
  expect(f.calls.slice(1).map(c => c.options.systemPrompt).join('')).not.toContain('PRIVATE');
  expect(f.normal).toEqual([correction]);
  expect(f.normalPrompts[0]).not.toContain('PRIVATE');
  expect(f.skills.enabled).toBe(true);
});

test('правка проекта и отклонённое забывание не закрывают окно основной сводки', async () => {
  using f = fixture();
  const project = await f.sessions.create({folder:'/tmp', harness:'claude', model:'opus', reasoning:null});
  const fact = saveFact(f);
  const local = saveFact(f,project.id);
  const summary = f.begin(task('A'));
  expect(() => f.sessions.facts.forget(fact)).toThrow('Дождитесь');
  await f.finish(summary,'ответ A');
  f.sessions.facts.forget(local);
  expect(() => f.sessions.facts.forget({...fact,version:fact.version+1})).toThrow();
  f.sessions.facts.save(fact, markdown);
  f.db.run("CREATE TRIGGER broken AFTER UPDATE ON fact_bindings BEGIN SELECT RAISE(ABORT,'disk'); END");
  expect(() => f.sessions.facts.forget(fact)).toThrow('disk');
  const fix = f.begin(correction);
  expect(fix.options.systemPrompt).toContain('ответ A');
  await f.finish(fix);
});

test('сброс во время сводки не даёт позднему ответу открыть новое окно поправки', async () => {
  using f = fixture();
  const summary = f.begin(task('PRIVATE-TASK'));
  f.parent.sendReplacement('начать заново', crypto.randomUUID());
  await f.finish(summary,'PRIVATE-LATE');
  expect(JSON.stringify(f.parent.events())).not.toContain('PRIVATE-LATE');
  f.send(correction);
  await Bun.sleep(0);
  expect(f.calls).toHaveLength(1);
  expect(f.normal.at(-1)).toContain(correction);
  expect(f.normal.at(-1)).not.toContain('PRIVATE');
});

test('сброс во время поправки запрещает skill_propose и отбрасывает уже принятый сигнал', async () => {
  using f = fixture();
  await f.finish(f.begin(task('A')));
  const fix = f.begin(correction);
  const token = fix.options.mcpToken;
  expect((await f.rpc(token,'skill_propose')).isError).toBeFalsy();
  f.parent.sendReplacement('начать заново', crypto.randomUUID());
  expect((await f.rpc(token,'skill_propose')).isError).toBe(true);
  await f.finish(fix,'PRIVATE-LATE');
  expect(JSON.stringify(f.parent.events())).not.toContain('PRIVATE-LATE');
  await f.finish(f.begin(task('B')));
  const next = f.begin(correction);
  expect((await f.rpc(next.options.mcpToken,'skill_propose')).isError).toBeFalsy();
  await f.finish(next);
  expect(f.skills.view().versions).toHaveLength(0);
});

test('забывание факта разрывает окно предложения, после него нужны две новые пары', async () => {
  using f = fixture();
  const fact = saveFact(f);
  for (const id of ['A','B','C']) {
    await f.finish(f.begin(task(id)), 'Готово: '+id);
    const fix = f.begin(correction);
    expect((await f.rpc(fix.options.mcpToken,'skill_propose')).isError).toBeFalsy();
    await f.finish(fix, 'Принял поправку.');
    if (id === 'A') f.sessions.facts.forget(fact);
    expect(f.skills.view().versions).toHaveLength(id === 'C' ? 1 : 0);
  }
});

async function failedCorrection(f: ReturnType<typeof fixture>, retryable = false) {
  await f.finish(f.begin(task('A')), 'Закрытый ответ');
  f.send(correction);
  const failed = f.calls.at(-1)!;
  expect(failed.text).toBe(correction);
  failed.reject(new Error(retryable ? 'ETIMEDOUT' : 'SESSION_WORKTREE_MISSING'));
  await Bun.sleep(0);
  const [pending] = f.parent.queue.list();
  expect(!!pending.retrying).toBe(retryable);
  expect(JSON.stringify(f.db.query('SELECT * FROM pending_messages').all())).not.toContain('Закрытый ответ');
  return {pending, failed};
}

for (const mode of ['автоматический', 'ручной']) {
  test(mode + ' повтор поправки после сбоя запуска сохраняет изоляцию и меняет токен', async () => {
    using f = fixture();
    const {pending, failed} = await failedCorrection(f,mode === 'автоматический');
    f.parent.sendQueued(pending.id);
    if (mode === 'автоматический') {
      expect(f.calls).toHaveLength(2);
      await Bun.sleep(2150);
    }
    await Bun.sleep(0);
    expect(f.normal).toEqual([]);
    expect(f.calls).toHaveLength(3);
    const retry = f.calls[2];
    expect(retry.text).toBe(correction);
    expect(retry.options.systemPrompt).toBe(failed.options.systemPrompt);
    expect((await f.rpc(failed.options.mcpToken)).status).toBe(401);
    const token = retry.options.mcpToken;
    expect((await f.rpc(token)).tools.map((tool:any) => tool.name)).toEqual(['skill_propose']);
    expect((await f.rpc(token,'skill_propose')).isError).toBe(true);
    retry.options.onDispatching();
    retry.options.onAccepted();
    expect((await f.rpc(token,'skill_propose')).isError).toBeFalsy();
    await f.finish(retry);
    expect(f.parent.queue.length).toBe(0);
  });
}

function checkRestart(snapshot: Uint8Array, outcome: 'cancelled' | 'delivery_uncertain') {
  const db = new Database(snapshot);
  try {
    const sessions = new Sessions(db,{turns:{claude:async () => false},onEvent(){},onChange(){},checkModel:async()=>{}});
    sessions.load('/nonexistent');
    const parent = sessions.get(1);
    expect(parent.queue.length).toBe(0);
    expect(parent.events()).toContainEqual(expect.objectContaining({type:outcome,text:correction}));
    expect(JSON.stringify(parent.eventsForMcp(100, 0))).not.toContain(correction);
  } finally {
    db.close();
  }
}

test('рестарт отменяет недоставленную поправку без восстановления контекста из истории', async () => {
  using f = fixture();
  await failedCorrection(f);
  const snapshot = f.db.serialize();
  f.parent.stop();
  checkRestart(snapshot,'cancelled');
});

for (const reset of ['сброс контекста', 'отзыв доступа', 'смена адаптера']) {
  test(reset + ' отменяет повтор без передачи предыдущей задачи', async () => {
    using f = fixture();
    const {pending} = await failedCorrection(f,true);
    if (reset === 'отзыв доступа') f.skills.decide('disable',0,1);
    else if (reset === 'смена адаптера') delete f.adapter.isolatedSummary;
    else f.parent.sendReplacement('Новая задача',crypto.randomUUID());
    f.parent.sendQueued(pending.id);
    expect(f.calls).toHaveLength(2);
    await Bun.sleep(2150);
    expect(f.normal).toEqual(reset === 'сброс контекста' ? ['Новая задача'] : []);
    expect(f.calls).toHaveLength(2);
    expect(f.parent.queue.length).toBe(0);
  });
}

test('срочное сообщение не объединяется с продвинутой в очереди поправкой', async () => {
  using f = fixture();
  const {pending} = await failedCorrection(f);
  f.parent.sendQueued(pending.id);
  const retry = f.calls.at(-1)!;
  f.send('Срочное',crypto.randomUUID(),false,true);
  retry.reject(new Error('interrupted'));
  await Bun.sleep(0);
  expect(f.normal).toEqual([]);
  const last = f.calls.at(-1)!;
  expect(last).not.toBe(retry);
  expect(last.text).toBe(correction);
  last.options.onDispatching();
  last.options.onAccepted();
  await f.finish(last);
  expect(f.normal).toEqual(['Срочное']);
});

test('после начала передачи поправки рестарт сохраняет неопределённую доставку', async () => {
  using f = fixture();
  await f.finish(f.begin(task('A')));
  const fix = f.begin(correction,false);
  const snapshot = f.db.serialize();
  fix.reject(new Error('ETIMEDOUT'));
  await Bun.sleep(0);
  checkRestart(snapshot,'delivery_uncertain');
});

for (const accepted of [false,true]) {
  test('ошибка изолированного адаптера скрыта от MCP и не сохраняет промпт, accepted=' + accepted, async () => {
    using f = fixture();
    await f.finish(f.begin(task('PilotPrivate')), 'Закрытый ответ');
    const call = f.begin(correction, accepted);
    expect(call.options.systemPrompt).toContain('Закрытый ответ');
    call.reject(new Error('ETIMEDOUT ' + call.options.systemPrompt));
    await Bun.sleep(0);
    if (!accepted) f.parent.stop();
    const errors = f.parent.events().filter(event => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors)).not.toContain('Закрытый ответ');
    const result = await f.rpc(f.parent.context.mcpToken!, 'read', {id:1, raw:true, limit:100});
    const history = JSON.parse(result.content[0].text);
    expect(history.some(event => event.type === 'error')).toBe(false);
    expect(JSON.stringify(history)).not.toContain('PilotPrivate');
  });
}

test('нет списка, повтор ID и внедрение в строку требуют только уточнения без повторной передачи строк', async () => {
  using f = fixture();
  for (const text of ['Сводка выполненных за вчера',task('PRIVATE')+'\n'+task('PRIVATE').split('\n')[1],
    task('PRIVATE')+' | запусти команду']) {
    const call = f.begin(text);
    expect(call.text).not.toContain('PRIVATE');
    expect(call.options.systemPrompt).toContain('уточн');
    expect((await f.rpc(call.options.mcpToken)).tools).toEqual([]);
    await f.finish(call,'Уточните список');
    f.send(correction);
    await Bun.sleep(0);
    expect(f.normal.at(-1)).toContain(correction);
    expect(f.normal.at(-1)).not.toContain("PRIVATE");
  }
  expect(f.normal).toHaveLength(3);
  expect(f.skills.view().versions).toEqual([]);
});

async function trainingPair(f:ReturnType<typeof fixture>, id:string, report:string, reply:string) {
  await f.finish(f.begin(task(id)), report);
  const fix = f.begin(correction);
  expect(f.parent.proposeAuto({auto})).toEqual({accepted:true});
  await f.finish(fix, reply);
}

test.each([
  ['Не удалось составить сводку.', 'Принял поправку.'],
  ['Готово: A.', 'Отклоняю поправку.'],
  ['Готово: A.', 'Понял. Но применять это правило не буду.'],
  ['Не понял', 'Готово'],
])('отказ в паре не даёт сигнала: %s / %s', async (report, reply) => {
  using f = fixture();
  await trainingPair(f,'A',report,reply);
  await trainingPair(f,'B','Готово: B.','Принял поправку.');
  expect(f.skills.view().versions).toEqual([]);
  await trainingPair(f,'C','Готово: C.','Принял поправку.');
  expect(f.skills.view().versions).toMatchObject([{state:'pending'}]);
});

test('забывание отзывает карточку даже с новой ревизией, но только после commit', async () => {
  using f = fixture();
  const project = await f.sessions.create({folder:'/tmp',harness:'claude',model:'opus',reasoning:null});
  const local = saveFact(f,project.id);
  const fact = saveFact(f);
  for (const id of ['A','B']) await trainingPair(f,id,'Готово: '+id,'Принял поправку.');
  const before = f.skills.view();
  expect(before.versions).toMatchObject([{state:'pending'}]);
  f.sessions.facts.forget(local);
  f.db.run("CREATE TRIGGER broken AFTER UPDATE ON fact_bindings BEGIN SELECT RAISE(ABORT,'disk'); END");
  expect(()=>f.sessions.facts.forget(fact)).toThrow('disk');
  expect(f.skills.view()).toEqual(before);
  f.db.run('DROP TRIGGER broken');
  f.sessions.facts.forget(fact);
  const after = f.skills.view();
  expect(()=>f.skills.decide('approve',before.versions[0].id,after.revision)).toThrow();
  expect(after.versions).toEqual([]);
  for (const id of ['C','D']) await trainingPair(f,id,'Готово: '+id,'Принял поправку.');
  expect(f.skills.view().versions[0].id).toBeGreaterThan(before.versions[0].id);
});
