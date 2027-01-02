import { canDispatch, reconcileAssignments } from './assignment-watch';
import { AndroidActions } from './android';
import { chatPage } from './chat';
import * as knowledge from './knowledge';
import { dispatcherFor, toolsFor } from './mcp-dispatcher';
import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';
import type { Turn, TurnOptions } from './harness';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createDispatcher, issueUrl, serveMcp } from './mcp';
import { instructionsFile, setSpecialistModel } from './persona';
import { VoiceCalls } from './calls';
import { Speech } from './speech';
import { Sessions } from './sessions';

type Call = { fail(error: Error): void; text: string; options: TurnOptions; start(): void; answer(text: string): void; end(completed: boolean): void };

function setup(root = '/nonexistent', previewBase?: string, onAppsChanged?: () => void, emit?: (event: any) => void, machines: Sessions["nodes"] = [], cameraFrame?: (owner:(message:object)=>void)=>Promise<string>, database = ':memory:', listModels?: NonNullable<Parameters<typeof serveMcp>[1]>['listModels']) {
  const calls: Call[] = [];
  const turn: Turn = (options, text) => new Promise((resolve, reject) => calls.push({
    fail: reject,
    text, options,
    start() { options.onDispatching(); options.onAccepted(); },
    answer(answer) { options.onEvent({ type: 'result', result: answer }); resolve(true); },
    end: resolve,
  }));
  const events: object[] = [];
  const delivered: {cursor?: number; text?: string}[] = [];
  const db = openDatabase(database);
  const sessions = new Sessions(db, {
    nodes: {list: () => machines, turn: () => turn},
    turns: { claude: turn, codex: turn, agy: turn },
    checkModel: async () => {},
    publish: event => events.push(event),
    onEvent(_, event) { emit?.(event); if (event.type === 'secretary_reply') delivered.push(event); },
    onChange() {},
  });
  sessions.load(root);
  const android = new AndroidActions();
  const server = serveMcp(sessions, { android,
    port: 0, cameraFrame,
    root,
    previewBase,
    onAppsChanged,
    listModels: listModels ?? (async harness => {
      if (harness === 'codex') throw new Error('codex not installed');
      return [{ id: 'opus', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }];
    }),
  });
  const rpc = async (callerId: number, method: string, params: unknown = {}) => {
    const res = await fetch(`${server.url}mcp/${callerId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${sessions.get(callerId).context.mcpToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text() };
  };
  const callTool = async (callerId: number, name: string, args: Record<string, unknown> = {}) => {
    const res = await rpc(callerId, 'tools/call', { name, arguments: args });
    expect(res.status).toBe(200);
    const content = res.body.result.content[0].text;
    return { isError: !!res.body.result.isError, data: res.body.result.isError ? content : JSON.parse(content) };
  };
  return { db, events, delivered, server, sessions, calls, rpc, callTool, android };
}

const servers: ReturnType<typeof serveMcp>[] = [];
afterAll(() => { for (const s of servers) s.stop(true); });

test('knowledge_publish через HTTP MCP передаёт Host исходные аргументы и идентификатор Specialist из токена', async () => {
  const {server, sessions, db, rpc, callTool} = setup();
  servers.push(server);
  const specialist = await sessions.create({folder:'/project', parentId:1, harness:'claude', model:'opus', reasoning:null});
  const tools = (await rpc(specialist.id, 'tools/list')).body.result.tools;
  const published = tools.find((tool:any) => tool.name === 'knowledge_publish');
  expect(published).toEqual(toolsFor(false,sessions.harnesses).find(tool=>tool.name==='knowledge_publish'));
  const schema = published.inputSchema;
  expect(schema.required).toEqual(['key','expected','entries','validUntil']);
  expect(schema.properties.entries.items.required).toEqual(['day','answer','source']);
  const question = 'Какая завтра встреча?';
  const day = new Date(Date.now()+86400000).toISOString().slice(0,10);
  const args = {key:'schedule', expected:0, validUntil:new Date(Date.now()+60000).toISOString(),
    entries:[{day,answer:'Встреча в 15 часов.',source:'Календарь'}]};
  const publish = () => callTool(specialist.id,'knowledge_publish',args);
  expect((await publish()).isError).toBe(true);
  knowledge.grantKnowledge(db,specialist.id,args.key,'UTC',[question]);
  expect(await publish()).toEqual({isError:false,data:{revision:1}});
  sessions.setFastMode(true);
  sessions.get(1).send(question, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
  expect(chatPage(db,1).messages.at(-1)?.text).toContain('Встреча в 15 часов.');
  knowledge.revokeKnowledge(db,specialist.id,args.key);
  expect((await publish()).isError).toBe(true);
});

test('knowledge_publish скрыт и недоступен вне видимого локального Specialist', async () => {
  const {server, sessions, rpc, callTool} = setup('/host',undefined,undefined,undefined,
    [{id:'remote',name:'Node',online:true,platform:'linux',harnesses:['claude']}]);
  servers.push(server);
  const settings = {harness:'claude',model:'opus',reasoning:null};
  const spec = await sessions.create({...settings,folder:'/project'});
  const internal = await sessions.create({...settings,folder:'/host/.secretary/private'});
  const call = await sessions.create({...settings,folder:'/host/call-test',parentId:1});
  const remote = await sessions.create({...settings,folder:'/remote',nodeId:'remote'});
  const name = 'knowledge_publish';
  const names = async (id:number) => (await rpc(id,'tools/list')).body.result.tools.map((t:any)=>t.name);
  expect(await names(spec.id)).toContain(name);
  sessions.setHidden(spec.id,true);
  for (const id of [1,spec.id,internal.id,call.id,remote.id]) {
    expect(await names(id)).not.toContain(name);
    expect((await callTool(id,name)).data).toContain('Неизвестный инструмент');
  }
  sessions.setHidden(spec.id,false);
  const local = dispatcherFor(sessions,spec.id,{},'internal');
  expect(local.schemas().map(t=>t.name)).not.toContain(name);
  await expect(local.execute(name,{})).rejects.toThrow('Неизвестный инструмент');
});

test('knowledge_publish повторно проверяет видимость и полномочия после tools/list', async () => {
  const {server,sessions} = setup();
  servers.push(server);
  const spec = await sessions.create({folder:'/project',harness:'claude',model:'opus',reasoning:null});
  const dispatcher = dispatcherFor(sessions,spec.id,{}, {reauthorize(){throw Error('Токен отозван');}});
  expect(dispatcher.schemas().map(t=>t.name)).toContain('knowledge_publish');
  await expect(dispatcher.execute('knowledge_publish',{})).rejects.toThrow('Токен отозван');
  sessions.setHidden(spec.id,true);
  await expect(dispatcher.execute('knowledge_publish',{})).rejects.toThrow('Неизвестный инструмент');
});

test('android_action доступен только Secretary и без подключённого устройства ничего не запускает', async () => {
  const env = setup();
  servers.push(env.server);
  const capabilities = await env.callTool(1, 'android_action', {action:'capabilities'});
  expect(capabilities.data).toMatchObject({available:false, devices:0, installed:[]});
  expect((await env.callTool(1, 'android_action', {action:'open', target:'telegram'})).isError).toBe(true);
  const spec = await env.callTool(1, 'send', {name:'Тест', folder:'/tmp/test', message:'пример'});
  expect((await env.callTool(spec.data.id, 'android_action', {action:'capabilities'})).isError).toBe(true);
});

for (const mode of [false, true]) test('MCP отклоняет поздний send предыдущего хода после приёма следующего, reply_to_user=' + mode, async () => {
  const { sessions, calls, server, rpc } = setup();
  servers.push(server);
  sessions.setExperimentalMode(mode);
  const main = sessions.get(1);
  main.send('первый');
  const first = calls[0];
  first.start();
  first.options.onSessionId('existing-session');
  const bearer = 'Bearer ' + first.options.mcpToken;
  main.send('второй');
  first.answer('готово');
  await flush();
  const next = calls[1];
  next.start();
  expect(next.options.resumeId).toBe('existing-session');

  const late = await fetch(server.url + 'mcp/1', {
    method: 'POST',
    headers: { authorization: bearer, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'send', arguments: { name: 'Тест', folder: '/tmp', message: 'позднее поручение' } } }),
  });
  expect(late.status).toBe(401);
  expect(calls).toHaveLength(2);
  const tools = await rpc(1, 'tools/list');
  expect(tools.body.result.tools.some((tool: any) => tool.name === 'reply_to_user')).toBe(mode);
  next.answer('готово');
  await flush();
});

test('Secretary Agent: list отдаёт сессии и модели, send создаёт Specialist с наследованием и поддерживает queue/immediate', async () => {
  const env = setup();
  servers.push(env.server);

  const tools = await env.rpc(1, 'tools/list');
  expect(tools.body.result.tools.map((t: any) => t.name)).toEqual(['begin_delegation', 'geo_reminders', 'schedule_add', 'schedule_list', 'schedule_remove', 'request_secret', 'sudo_run', 'skill_propose', 'commitments', 'memory_search', 'recall', 'note_list', 'note_get', 'note_save', 'list', 'change_model', 'send', 'read', 'stop', 'hide', 'send_file', 'send_album', 'preview_html', 'html_render', 'publish_html', 'apps', 'call_task', 'android_action', 'report_issue', 'job_start', 'job_read', 'memory_propose']);
  expect(tools.body.result.tools.find((t: any) => t.name === 'request_secret').inputSchema.properties.replace).toEqual({type:'boolean'});

  const listed = await env.callTool(1, 'list');
  expect(listed.isError).toBe(false);
  expect(listed.data.sessions).toEqual([]);
  expect(listed.data.models).toEqual({ claude: [{ id: 'opus', reasoning: ['low', 'high'] }], agy: [{ id: 'opus', reasoning: ['low', 'high'] }] });

  const created = await env.callTool(1, 'send', { name: 'Заметки', folder: '/tmp/notes', message: 'разбери' });
  expect(created.isError).toBe(false);
  const specId = created.data.id;
  expect(env.sessions.get(specId).info).toMatchObject({ name: 'Заметки', folder: '/tmp/notes', harness: 'claude', model: 'opus', parent_id: 1 });

  env.calls[0].start();
  await env.callTool(1, 'send', { id: specId, message: 'в очередь' });
  expect(env.calls[0].options.interrupt.aborted).toBe(false);

  await env.callTool(1, 'send', { id: specId, message: 'срочно', immediate: true });
  expect(env.calls[0].options.interrupt.aborted).toBe(true);
});

test('MCP: agy входит в выбор send/list, Specialist и Worker наследуют harness и модель', async () => {
  const env = setup();
  servers.push(env.server);
  const tools = await env.rpc(1, 'tools/list');
  const sendTool = tools.body.result.tools.find((tool: any) => tool.name === 'send');
  expect(sendTool.inputSchema.properties.harness.enum).toContain('agy');
  const created = await env.callTool(1, 'send', { name: 'Antigravity', folder: '/tmp/agy', message: 'go', harness: 'agy', model: 'opus' });
  expect(created.isError).toBe(false);
  expect(env.sessions.get(created.data.id).info).toMatchObject({ harness: 'agy', model: 'opus' });
  const worker = await env.callTool(created.data.id, 'send', { name: 'worker', message: 'w' });
  expect(worker.isError).toBe(false);
  expect(env.sessions.get(worker.data.id).info).toMatchObject({ parent_id: created.data.id, harness: 'agy', model: 'opus' });
});

test('Specialist изолирован на своих детях, наследует folder, а Worker получает только свой recall', async () => {
  const env = setup();
  servers.push(env.server);

  const s1 = (await env.callTool(1, 'send', { name: 'Проект А', folder: '/tmp/a', message: 'старт' })).data.id;
  const s2 = (await env.callTool(1, 'send', { name: 'Проект Б', folder: '/tmp/b', message: 'старт' })).data.id;

  const childRes = await env.callTool(s1, 'send', { name: 'фича', message: 'сделай' });
  expect(childRes.isError).toBe(false);
  const childId = childRes.data.id;
  expect(env.sessions.get(childId).info).toMatchObject({ parent_id: s1, folder: '/tmp/a' });

  expect((await env.callTool(s1, 'list')).data.sessions.map((s: any) => s.id)).toEqual([childId]);
  expect((await env.callTool(s1, 'send', { id: s2, message: 'чужой' })).isError).toBe(true);
  expect((await env.callTool(s1, 'read', { id: 1 })).isError).toBe(true);
  expect((await env.callTool(s1, 'stop', { id: s2 })).isError).toBe(true);

  const denied = await env.rpc(childId, 'tools/list');
  expect(denied.body.result.tools.map((t:any)=>t.name)).toEqual(['recall']);
  expect((await env.callTool(childId, 'list')).isError).toBe(true);

  await env.callTool(1, 'stop', { id: s1 });
  expect(env.calls[0].options.stop.aborted).toBe(true);
  expect(env.calls[2].options.stop.aborted).toBe(true);
});

test('read по умолчанию отдаёт очищенные сообщения, а с raw: true — сырые события', async () => {
  const env = setup();
  servers.push(env.server);

  const s1 = (await env.callTool(1, 'send', { name: 'Проект', folder: '/tmp/p', message: 'привет' })).data.id;
  env.calls[0].start();
  env.calls[0].options.onEvent({ type: 'tool_use', name: 'Bash' });
  env.calls[0].answer('готово');
  await flush();

  const clean = await env.callTool(1, 'read', { id: s1 });
  expect(clean.data).toEqual([
    { kind: 'user', text: 'привет', images: 0 },
    { kind: 'agent', text: 'готово' },
  ]);

  const raw = await env.callTool(1, 'read', { id: s1, raw: true, limit: 10 });
  expect(raw.data.some((e: any) => e.type === 'tool_use')).toBe(true);
  const tail = await env.callTool(1, 'read', { id: s1, raw: true, limit: 2 });
  expect(tail.data).toEqual(raw.data.slice(-2));
});

test('send_file показывает копию файла в чате того, кто его отправил: Secretary Agent или Specialist', async () => {
  const root = await mkdtemp(join(tmpdir(), 'secretary-send-file-'));
  try {
    const env = setup(root);
    servers.push(env.server);
    await writeFile(join(root, 'кот.png'), 'PNG');
    const sent = await env.callTool(1, 'send_file', { path: join(root, 'кот.png'), caption: 'Вот кот' });
    expect(sent).toEqual({ isError: false, data: { name: 'кот.png', size: 3 } });
    const [message] = env.sessions.chatHistory(1, 1) as any[];
    expect(message).toMatchObject({ kind: 'agent', text: 'Вот кот', files: [{ name: 'кот.png', size: 3, type: 'image/png' }] });
    expect(await readFile(join(root, 'files', message.files[0].id, 'кот.png'), 'utf8')).toBe('PNG');
    expect((await env.callTool(1, 'send_file', { path: join(root, 'нет.png') })).isError).toBe(true);

    const { id } = (await env.callTool(1, 'send', { name: 'S', folder: root, message: 'go' })).data;
    await writeFile(join(root, 'таблица.CsV'), 'a,b');
    for (const caller of [1, id]) {
      expect((await env.callTool(caller, 'send_file', { path: join(root, 'таблица.CsV') })).isError).toBe(true);
    }
    expect((await env.callTool(id, 'send_file', { path: 'кот.png' })).isError).toBe(false);
    expect((env.sessions.chatHistory(id, 1) as any[])[0]).toMatchObject({ kind: 'agent', files: [{ name: 'кот.png' }] });
    expect(env.sessions.chatHistory(1, 5).filter((m: any) => m.files)).toHaveLength(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const clean of [false,true]) test('Альбом сохраняет порядок, подписи и границы хода, clean='+clean, async()=>{
  const root=await mkdtemp(join(tmpdir(),'secretary-album-'));
  try {
    const {db,sessions,calls,server,callTool}=setup(root);
    servers.push(server);
    sessions.setExperimentalMode(clean);
    const main=sessions.get(1);
    main.send('Покажи снимки');
    calls[0].start();
    const photos=Array.from({length:6},(_,i)=>({path:join(root,i+'.png'),caption:'Снимок '+i}));
    photos[2].caption='NO_REPLY';
    for (const {path,caption} of photos) await writeFile(path,caption);
    const read=()=>chatPage(db,1,undefined,undefined,clean).messages.filter(m=>m.kind==='agent' && m.files) as any[];
    const csv=join(root,'личное.csv');
    await writeFile(csv,'x');
    expect((await callTool(1,'send_album',{photos:[photos[0],{path:csv}]})).isError).toBe(true);
    expect(read()).toHaveLength(0);
    expect(await callTool(1,'send_album',{photos,caption:'Экран'})).toEqual({isError:false,data:{count:6}});
    const [album]=read();
    expect(album.text).toBe('Экран');
    expect(album.files.map((file:any)=>file.caption)).toEqual(photos.map((p,i)=>clean && i===2 ? '' : p.caption));
    for (const [i,file] of album.files.entries())
      expect(await readFile(join(root,'files',file.id,file.name),'utf8')).toBe(photos[i].caption);
    const send=(i:number)=>callTool(1,'send_file',{...photos[i],albumId:'screens'});
    for (let i=0;i<6;i++) expect((await send(i)).isError).toBe(false);
    const page=read();
    expect(page).toHaveLength(7);
    expect(page[1].albumId).toBeTruthy();
    expect(page.slice(1).every(m=>m.albumId===page[1].albumId)).toBe(true);
    expect(read()).toEqual(page);
    main.send('Другая серия');
    calls[0].answer('готово');
    await flush();
    calls[1].start();
    expect((await send(0)).isError).toBe(false);
    expect(read().at(-1).albumId).not.toBe(page[1].albumId);
    expect((await callTool(1,'send_album',{photos:[photos[0]],caption:'Общая'})).isError).toBe(false);
    expect(read().at(-1)).toMatchObject({text:'Общая',files:[{caption:'Снимок 0'}]});
    calls[1].answer('готово');
    await flush();
  } finally {await rm(root,{recursive:true,force:true})}
});

test('report_issue: ссылка на новый issue с текстом и версией', () => {
  const url = new URL(issueUrl('Не работает Power', 'Нажал Power — ничего', { harness: 'claude', model: 'opus' }, 'abc123'));
  expect(url.origin + url.pathname).toBe('https://github.com/GitHubFoxy/secretary/issues/new');
  expect(url.searchParams.get('title')).toBe('Не работает Power');
  expect(url.searchParams.get('body')).toContain('Нажал Power — ничего');
  expect(url.searchParams.get('body')).toContain('Версия: abc123');
  expect(url.searchParams.get('body')).toContain('Harness: claude, модель opus');
});

test('Secretary Agent: list показывает видимых Specialists, скрытые — только по hidden: true', async () => {
  const env = setup();
  servers.push(env.server);
  const settings = { harness: 'claude', model: 'opus', reasoning: null };
  const active = await env.sessions.create({ ...settings, folder: '/tmp/a', parentId: 1, name: 'Активный' });
  const settled = await env.sessions.create({ ...settings, folder: '/tmp/b', parentId: 1, name: 'Завершённый' });
  await env.sessions.create({ ...settings, folder: '/tmp/a', parentId: active.id, name: 'Worker' });
  settled.setHidden(true);

  const names = async (args = {}) => (await env.callTool(1, 'list', args)).data.sessions.map((s: any) => s.name);
  expect(await names()).toEqual(['Активный']);
  expect(await names({ hidden: true })).toEqual(['Завершённый']);
});

test('новый Specialist берёт модель из настройки владельца и получает его инструкции; Worker их не получает', async () => {
  const root = mkdtempSync(join(tmpdir(), 'secretary-'));
  setSpecialistModel(root, { harness: 'codex', model: 'gpt', reasoning: 'high' });
  writeFileSync(instructionsFile(root, 'specialist'), 'Не пушить без «да».');
  const env = setup(root);
  servers.push(env.server);

  const created = await env.callTool(1, 'send', { name: 'Проект', folder: '/tmp/p', message: 'начни' });
  expect(env.sessions.get(created.data.id).info).toMatchObject({ harness: 'codex', model: 'gpt', reasoning: 'high' });
  expect(env.calls[0].options.systemPrompt).toContain('Ты — Specialist');
  expect(env.calls[0].options.systemPrompt).toContain('Не пушить без «да».');

  const worker = await env.callTool(created.data.id, 'send', { name: 'Фича', message: 'сделай' });
  expect(env.sessions.get(worker.data.id).info).toMatchObject({ harness: 'codex', model: 'gpt', reasoning: 'high' });
  expect(env.calls[1].options.systemPrompt).toContain('ingest');
  expect(env.calls[1].options.systemPrompt).not.toContain('Не пушить без «да».');
  expect(env.calls[1].options.systemPrompt).not.toContain('Ты — Specialist');

  setSpecialistModel(root, null);
  const second = await env.callTool(1, 'send', { name: 'Другой', folder: '/tmp/q', message: 'начни' });
  expect(env.sessions.get(second.data.id).info).toMatchObject({ harness: 'claude', model: 'opus' });
});

test('MCP проверяет токен Session, Host и Origin', async () => {
  const env = setup();
  servers.push(env.server);
  const specialist = await env.sessions.create({ harness: 'claude', model: 'opus', reasoning: null, folder: '/tmp', parentId: 1 });
  const tokens = (env.sessions as any).tokens;
  const request = (authorization?: string, extra: Record<string, string> = {}) => fetch(`${env.server.url}mcp/1`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}), ...extra },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  expect((await request()).status).toBe(401);
  expect((await request(`Bearer ${tokens.get(specialist.id)}`)).status).toBe(401);
  expect((await request(`Bearer ${tokens.get(1)}`)).status).toBe(200);
  expect((await request(`Bearer ${tokens.get(1)}`, { host: 'evil.example' })).status).toBe(403);
  expect((await request(`Bearer ${tokens.get(1)}`, { origin: 'http://127.0.0.1' })).status).toBe(403);
});

test('recall ищет историю вызывающей Session через MCP', async () => {
  const env = setup();
  servers.push(env.server);
  const id = (await env.callTool(1, 'send', { name: 'Проект', folder: '/tmp', message: 'редкая фраза' })).data.id;
  env.calls[0].start();
  expect((await env.callTool(id, 'recall', { query: 'редкая' })).data[0].text).toContain('редкая фраза');
  expect((await env.callTool(1, 'recall', { query: 'редкая' })).data).toEqual([]);
});

test('Worker получает отдельный worktree от HEAD и удаление Session сохраняет файлы', async () => {
  const root = await mkdtemp(join(tmpdir(), 'secretary-worktree-'));
  const repo = join(root, 'repo');
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  try {
    await import('node:fs/promises').then(fs => fs.mkdir(repo));
    git('init'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test');
    await writeFile(join(repo, 'file'), 'committed');
    git('add', 'file'); git('commit', '-m', 'initial');
    const head = git('rev-parse', 'HEAD');
    await writeFile(join(repo, 'file'), 'uncommitted');
    const env = setup(root); servers.push(env.server);
    const specialist = (await env.callTool(1, 'send', { name: 'S', folder: repo, message: 'go' })).data.id;
    const work = { name: 'W', message: 'go', worktree: true };
    const keyed = { ...work, mode: 'follow_up', clientMessageId: crypto.randomUUID() };
    const results = await Promise.all([work, keyed].map(args => env.callTool(specialist, 'send', args)));
    expect((await env.callTool(specialist, 'send', keyed)).data).toEqual(results[1].data);
    expect(env.calls).toHaveLength(3);
    for (const result of results) {
      expect(result.isError).toBe(false);
      const { id, folder, branch } = result.data;
      expect(await readFile(join(folder, 'file'), 'utf8')).toBe('committed');
      expect(git('-C', folder, 'rev-parse', 'HEAD')).toBe(head);
      expect(git('-C', folder, 'branch', '--show-current')).toBe(branch);
      expect(env.sessions.get(id).info.branch).toBe(branch);
      await writeFile(join(folder, 'file'), 'worker changes');
      env.calls.find(call => call.options.folder === folder)!.end(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      env.sessions.delete(id);
      expect(await readFile(join(folder, 'file'), 'utf8')).toBe('worker changes');
    }
    expect(results[0].data.folder).not.toBe(results[1].data.folder);
    expect((await env.callTool(specialist, 'send', { id: 2, message: 'x', worktree: true })).isError).toBe(true);
    expect((await env.callTool(specialist, 'send', { name: 'W', message: 'x', folder: repo, worktree: true })).isError).toBe(true);
    const other = (await env.callTool(1, 'send', { name: 'S', folder: root, message: 'go' })).data.id;
    expect((await env.callTool(other, 'send', { name: 'W', message: 'x', worktree: true })).isError).toBe(true);
    const before = git('worktree', 'list', '--porcelain');
    const branches = git('branch', '--list');
    const create = env.sessions.create.bind(env.sessions);
    env.sessions.create = async settings => {
      const child = await create(settings);
      (env.sessions as any).tokens.set(specialist, 'rotated');
      return child;
    };
    const stale = await env.callTool(specialist, 'send', { name: 'W', message: 'late', worktree: true });
    expect(stale.isError).toBe(true);
    expect(env.sessions.list().some(s => s.parent_id === specialist)).toBe(false);
    expect(git('worktree', 'list', '--porcelain')).toBe(before);
    expect(git('branch', '--list')).toBe(branches);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('расписания доступны Specialist только для себя и Secretary Agent', async () => {
  const env = setup();
  servers.push(env.server);
  const first = (await env.callTool(1, 'send', { name: 'A', folder: '/tmp/a', message: 'старт' })).data.id;
  const second = (await env.callTool(1, 'send', { name: 'B', folder: '/tmp/b', message: 'старт' })).data.id;
  const worker = (await env.callTool(first, 'send', { name: 'worker', message: 'старт' })).data.id;
  expect((await env.callTool(first, 'geo_reminders', {op:'apply'})).isError).toBe(true);
  expect((await env.callTool(first, 'schedule_add', { message: 'себе', cron: '* * * * *' })).isError).toBe(false);
  expect((await env.callTool(first, 'schedule_add', { message: 'Secretary', session_id: 1, cron: '* * * * *' })).isError).toBe(false);
  expect((await env.callTool(first, 'schedule_add', { message: 'чужой', session_id: second, cron: '* * * * *' })).isError).toBe(true);
  expect((await env.callTool(first, 'schedule_add', { message: 'worker', session_id: worker, cron: '* * * * *' })).isError).toBe(true);
  expect((await env.callTool(first, 'schedule_list')).data).toHaveLength(2);
  expect((await env.callTool(worker, 'schedule_list')).isError).toBe(true);
});

 test('hide управляет только непосредственными детьми', async () => {
  const env = setup();
  servers.push(env.server);
  const spec = (await env.callTool(1, 'send', { name: 'S', folder: '/tmp/s', message: 'go' })).data.id;
  const worker = (await env.callTool(spec, 'send', { name: 'W', message: 'go' })).data.id;
  expect((await env.callTool(1, 'hide', { id: worker, hidden: true })).isError).toBe(true);
  expect((await env.callTool(spec, 'hide', { id: spec, hidden: true })).isError).toBe(true);
  expect((await env.callTool(spec, 'hide', { id: worker, hidden: true })).isError).toBe(false);
  expect(env.sessions.get(worker).info.hidden).toBe(1);
  expect((await env.callTool(spec, 'hide', { id: worker, hidden: false })).isError).toBe(false);
  expect(env.sessions.get(worker).info.hidden).toBe(0);
  expect((await env.callTool(1, 'hide', { id: spec, hidden: true })).isError).toBe(false);
  expect(env.sessions.get(spec).info.hidden).toBe(1);
});


test('commitments: reply_to_user перед NO_REPLY остаётся ответом с доказательством', async () => {
  const {db,sessions,server,calls,callTool} = setup();
  servers.push(server);
  sessions.setExperimentalMode(true);
  sessions.get(1).send('Что сделано?', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  await callTool(1,'reply_to_user',{text:'Готово'});
  calls[0].answer('NO_REPLY');
  await flush();
  const step = (await import('./commitments')).weekly(db,0).steps[0];
  expect(step.state).toBe('reported');
  expect(step.result).toBeNumber();
  expect(step.gap).not.toBe('no_result');
});

test('commitments: HTTP MCP → Specialist → Worker → возврат в #1, повтор UUID и граница доступа', async () => {
  const {sessions,server,calls,callTool} = setup();
  servers.push(server);
  const owner = sessions.get(1);
  const ask = (text:string) => owner.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  const first = ask('Проверь пульсацию и выложи');
  calls[0].start();
  const send = {name:'UI',folder:'/tmp/p',message:'Проверь фон',mode:'follow_up',clientMessageId:crypto.randomUUID()};
  const child = (await callTool(1,'send',send)).data;
  expect(child.id).toBeGreaterThan(1);
  expect((await callTool(1,'send',send)).data.id).toBe(child.id);
  calls[1].start();
  expect((await callTool(child.id,'commitments')).isError).toBe(true);
  const worker = await callTool(child.id,'send',{name:'CSS',message:'Проверь CSS',mode:'follow_up',clientMessageId:crypto.randomUUID()});
  expect(worker.isError).toBe(false);
  calls[2].start();
  calls[0].answer('Передам');
  calls[1].answer('Жду');
  await flush();
  calls[2].answer('PRIVATE_WORKER_RESULT');
  await flush();
  for (let i=3;i<calls.length;i++) {
    calls[i].start();
    calls[i].answer('Ответ');
    await flush();
  }
  expect((await callTool(1,'commitments')).isError).toBe(true);
  ask('Что я просил за неделю?');
  calls.at(-1)!.start();
  const page = (await callTool(1,'commitments')).data;
  expect(page.steps.filter((s:any)=>s.kind==='send')).toHaveLength(2);
  expect(page.steps[0]).toMatchObject({id:first,state:'reported',gap:'deployment_unconfirmed'});
  expect(page.steps[1]).toMatchObject({session:child.id,parent:first});
  expect(page.steps[2]).toMatchObject({session:worker.data.id,parent:child.queueId});
  expect(page.steps.some((s:any)=>s.session===1 && s.kind==='report' && s.input)).toBe(true);
  expect(JSON.stringify(page)).not.toContain('PRIVATE_WORKER_RESULT');
  calls.at(-1)!.answer('Ответ');
  await flush();
});

test('commitments: уточнение принято до send, отказ и повторное подключение с тем же UUID', async () => {
  const {sessions,server,calls,callTool} = setup();
  servers.push(server);
  const owner = sessions.get(1);
  const send = (text:string,id=crypto.randomUUID()) => owner.send(text, [], { inputFiles: [], clientMessageId: id, ownerInput: {steer:true} });
  const first = send('Шапка');
  calls[0].start();
  calls[0].options.onSteer!(async (_,dispatch)=>{dispatch();return 'accepted'});
  const uuid = crypto.randomUUID();
  const next = send('Только яркость',uuid);
  await flush();
  send('Только яркость',uuid);
  expect((await callTool(1,'send',{id:9876,message:'Проверь'})).isError).toBe(true);
  await callTool(1,'send',{name:'UI',folder:'/tmp/p',message:'Проверь яркость'});
  const page = (await callTool(1,'commitments')).data;
  expect(page.steps).toHaveLength(3);
  expect(page.steps[1]).toMatchObject({id:next,turn_id:first,rejected:expect.any(Number)});
  expect(page.steps[2]).toMatchObject({parent:next,kind:'send'});
  calls[0].answer('Передам');
  await flush();
  const {weekly} = await import('./commitments');
  expect(weekly(sessions.db,0).steps.some(s=>s.gap==='promise_without_send')).toBe(false);
});

test('commitments: отказ журнала при завершении не оставляет занятый ход', async () => {
  const {db,sessions,server,calls} = setup();
  servers.push(server);
  const owner = sessions.get(1);
  owner.send('Фон', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  db.run("CREATE TRIGGER broken BEFORE UPDATE OF result ON request_steps BEGIN SELECT RAISE(ABORT,'disk'); END");
  owner.send('Дальше');
  calls[0].answer('Ответ');
  await flush();
  expect(calls[1].text).toContain('Дальше');
  calls[1].start();
  calls[1].answer('Ответ');
  await flush();
});

test('commitments: обещание, длинная просьба, проверка, выкладка и замена требуют разных доказательств', async () => {
  const {db,sessions,server,calls} = setup();
  servers.push(server);
  const {weekly} = await import('./commitments');
  const ask = async (text:string, answer='Ответ') => {
    const id = sessions.get(1).send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
    calls.at(-1)!.start();
    calls.at(-1)!.answer(answer);
    await flush();
    return id;
  };
  const id = await ask('Исправь фон ' + ' '.repeat(510) + 'и выложи','Передам специалисту');
  const root = () => weekly(db,0).steps[0];
  expect(root().gap).toBe('promise_without_send');
  await ask('Проверено #'+id+': не работает');
  expect(root().verified).toBeNull();
  await ask('Проверено по просьбе №'+id);
  expect(root().outcome).toBeUndefined();
  await ask('Выложено по просьбе №'+id);
  expect(root().outcome).toBe('succeeded');
  const old = await ask('Вместо этого исправь #543');
  await ask('Заменяю по просьбе №'+old);
  expect(weekly(db,0).steps.find(s=>s.id===old)?.outcome).toBe('superseded');
});

test('commitments: #485 лимит после ACK переживает рестарт без продолжения', async () => {
  const dir = mkdtempSync(join(tmpdir(),'commitment-'));
  const file = join(dir,'db');
  const {weekly} = await import('./commitments');
  try {
    const a = setup(undefined,undefined,undefined,undefined,[],undefined,file);
    servers.push(a.server);
    const id = a.sessions.get(1).send('Проверить #485', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
    a.calls[0].start();
    a.calls[0].options.onSteer!(async (_,dispatch)=>{dispatch();return 'accepted'});
    const correction = a.sessions.get(1).send('Только на стенде', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
    await flush();
    const error = {codexErrorInfo:'usageLimitExceeded', resetsAt:Math.floor(Date.now()/1000)+3600};
    a.calls[0].options.onEvent({method:'error', params:{willRetry:false,error}});
    a.calls[0].options.onEvent({method:'turn/completed', params:{turn:{status:'failed',error}}});
    a.calls[0].end(false);
    await flush();
    expect(weekly(a.db,0).steps[0].state).toBe('limit');
    a.db.close();
    const b = setup(undefined,undefined,undefined,undefined,[],undefined,file);
    servers.push(b.server);
    for(let i=0;i<2;i++) b.sessions.schedules.tick(Date.now()+7200000);
    expect(b.calls).toHaveLength(0);
    expect(weekly(b.db,0).steps[1]).toMatchObject({id:correction,turn_id:id,state:'limit'});
    expect(weekly(b.db,0).steps).toHaveLength(2);
    b.db.close();
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('commitments: #543, потерянный ACK, отмена и повторная ошибка не становятся успехом', async () => {
  const {db,sessions,server,calls} = setup();
  servers.push(server);
  const {weekly} = await import('./commitments');
  const owner = sessions.get(1);
  const ask = (text:string,steer=false) => owner.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer} });
  ask('Проверь #543');
  calls[0].start();
  const cancel = ask('PRIVATE_CANCEL');
  owner.queue.cancel(cancel,[]);
  calls[0].options.onSteer!(async (_,dispatch)=>{dispatch(); throw Error('ACK')});
  ask('PRIVATE_UNKNOWN',true);
  await flush();
  calls[0].answer('Ошибка');
  await flush();
  ask('Проверь снова');
  calls[1].start();
  calls[1].answer('Ошибка');
  await flush();
  const page = weekly(db,0);
  expect(page.steps.map(s=>s.state)).toEqual(['failed','cancelled','unknown','failed']);
  expect(JSON.stringify(page)).not.toContain('PRIVATE_');
  expect(page.repeatedFailures[0].turns).toHaveLength(2);
  ask('Итог');
  expect(calls[2].options.systemPrompt).toContain('Обнаружены повторные сбои');
  calls[2].start();
  calls[2].answer('Ответ');
  await flush();
});

test('commitments: рестарт между отправкой и ACK оставляет неизвестный исход без повтора', async () => {
  const dir = mkdtempSync(join(tmpdir(),'commitment-'));
  const file = join(dir,'db');
  const {weekly} = await import('./commitments');
  try {
    const a = setup(undefined,undefined,undefined,undefined,[],undefined,file);
    servers.push(a.server);
    const uuid = crypto.randomUUID();
    const text = 'Не запускать повторно';
    a.sessions.get(1).send(text, [], { inputFiles: [], clientMessageId: uuid, ownerInput: {} });
    a.calls[0].options.onDispatching();
    expect(weekly(a.db,0).steps[0].state).toBe('dispatching');
    a.db.close();
    const b = setup(undefined,undefined,undefined,undefined,[],undefined,file);
    servers.push(b.server);
    b.sessions.get(1).send(text, [], { inputFiles: [], clientMessageId: uuid, ownerInput: {} });
    await flush();
    expect(b.calls).toHaveLength(0);
    expect(weekly(b.db,0).steps).toMatchObject([{state:'unknown',text:null}]);
    b.db.close();
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('publish_html доступен Secretary Agent и Specialist и сохраняет сообщение в их чате', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-preview-'));
  try {
    await writeFile(join(root, 'page.html'), '<h1>hello</h1>');
    const env = setup(root, 'https://preview.example.com');
    servers.push(env.server);
    const specialist = (await env.callTool(1, 'send', { name: 'Проект', folder: root, message: 'старт' })).data.id;
    for (const id of [1, specialist]) {
      const result = await env.callTool(id, 'publish_html', { path: join(root, 'page.html') });
      expect(result.isError).toBe(false);
      expect(result.data.url).toStartWith('https://preview.example.com/');
      expect(env.sessions.chatHistory(id, 10).some((message: any) => message.preview?.url === result.data.url)).toBe(true);
    }
    expect((await env.callTool(1, 'publish_html', { path: join(root, 'missing.html') })).isError).toBe(true);
    const disabled = setup(root, '');
    servers.push(disabled.server);
    expect((await disabled.callTool(1, 'publish_html', { path: join(root, 'page.html') })).data).toContain('Публикация не настроена');
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('skill_propose доступен Secretary Agent и Specialist и показывает предложение в чате', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skill-mcp-'));
  const env = setup(root); servers.push(env.server);
  const id = (await env.callTool(1, 'send', { name: 'Проект', folder: root, message: 'работай' })).data.id;
  for (const caller of [1, id]) {
    const result = await env.callTool(caller, 'skill_propose', { name: 'example', content: 'новая версия', reason: 'повторяется' });
    expect(result.isError).toBe(false);
    expect(env.sessions.get(caller).events().some((event: any) => event.type === 'skill_request' && event.id === result.data.id)).toBe(true);
  }
  await rm(root, { recursive: true, force: true });
});

test('представление агентов совпадает с tools/list и скрывает токены и секреты', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-view-'));
  const { agentView } = await import('./observability');
  const { Secrets } = await import('./secrets');
  const { ExternalMcp } = await import('./external-mcp');
  try {
    const env = setup(root); servers.push(env.server);
    await new Secrets(root).set('KEY', 'secret-"value');
    new ExternalMcp(root).save([{name:'external', enabled:true, roles:['secretary'], type:'http', url:'https://example.com/?key=private-query', headers:{Authorization:'Bearer ${secret:KEY}'}}]);
    const view = await agentView(root, env.sessions, '1');
    expect(view.roles.secretary.tools).toEqual((await env.rpc(1, 'tools/list')).body.result.tools);
    for (const role of ['secretary', 'specialist']) {
      expect(view.roles[role].tools.find((tool: any) => tool.name === 'hide').description).toMatch(/^Скрыть или вернуть (Worker|Specialist) в боковой панели только по прямой просьбе владельца\.$/);
      expect(view.roles[role].prompt).toContain('только по прямой просьбе владельца');
    }
    const text = JSON.stringify(view);
    expect(text).not.toContain((env.sessions as any).tokens.get(1));
    expect(text).not.toContain('secret-');
    expect(text).not.toContain('private-query');
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('запрос секрета через MCP завершается после подтверждения владельца', async () => {
  const root = await mkdtemp(join(tmpdir(), 'approval-mcp-'));
  const env = setup(root); servers.push(env.server);
  try {
    const specialistId = (await env.callTool(1, 'send', {name:'Тестовый специалист', folder:root, message:'проверка'})).data.id;
    const waiting = env.callTool(specialistId, 'request_secret', {name:'EXAMPLE', reason:'проверка'});
    let settled = false;
    void waiting.then(() => { settled = true; });
    let request: any;
    for (let n = 0; n < 100 && !request; n++) {
      request = env.sessions.get(specialistId).events().find((event: any) => event.type === 'secret_request');
      if (!request) await Bun.sleep(5);
    }
    expect(request?.id).toBeDefined();
    expect(settled).toBe(false);
    await env.sessions.approvals.secrets.approve(request.id, 'example-value');
    const result = await waiting;
    expect(result.isError).toBe(false);
    expect(result.data).toBe('Секрет EXAMPLE сохранён');
    expect(env.sessions.get(specialistId).events().find((event: any) => event.type === 'secret_result')).toMatchObject({id:request.id, status:'saved'});
    expect(JSON.stringify(env.sessions.get(specialistId).events())).not.toContain('example-value');
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('apps общие для Host, create и open показывают карточку только в чате вызвавшего агента', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-apps-'));
  try {
    await writeFile(join(root, 'page.html'), '<h1>hello</h1>');
    let changes = 0;
    const { server, sessions, callTool } = setup(root, 'https://preview.example.com', () => { changes++; });
    servers.push(server);
    const specialist = (await callTool(1, 'send', { name: 'Проект', folder: root, message: 'старт' })).data.id;
    const cards = (caller: number) => sessions.chatHistory(caller, 20).flatMap(message =>
      message.kind === 'agent' && message.preview ? [message.preview] : []);
    const created = await callTool(specialist, 'apps', { action: 'create', name: 'Проект', path: 'page.html' });
    expect(created.isError).toBe(false);
    const app = created.data;
    expect(app).toMatchObject({ name: 'Проект', pinned: false, expires_at: expect.any(String) });
    expect(app.url).toStartWith('https://preview.example.com/');
    expect((await callTool(1, 'apps', { action: 'list' })).data).toContainEqual(app);
    const { id } = app;
    expect((await callTool(1, 'apps', { action: 'get', id })).data).toEqual(app);
    expect((await callTool(1, 'apps', { action: 'update', id })).isError).toBe(true);
    expect((await callTool(1, 'apps', { action: 'update', id, name: 'Новое' })).data.name).toBe('Новое');
    expect((await callTool(specialist, 'apps', { action: 'update', id, path: './page.html' })).data.name).toBe('Новое');
    const pinned = (await callTool(1, 'apps', { action: 'pin', id })).data;
    expect(pinned).toMatchObject({ id, name: 'Новое', pinned: true, expires_at: null });
    expect((await callTool(1, 'apps', { action: 'open', id })).data).toEqual(pinned);
    expect((await callTool(1, 'apps', { action: 'unpin', id })).data.pinned).toBe(false);
    expect((await callTool(1, 'apps', { action: 'delete', id })).isError).toBe(false);
    expect((await callTool(1, 'apps', { action: 'open', id })).isError).toBe(true);
    // Two updates, pin, unpin and deletion. Create/open publish a chat event instead.
    expect(changes).toBe(5);
    expect(cards(specialist)).toEqual([app]);
    expect(cards(1)).toEqual([pinned]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Node выбирается по имени только при создании, удалённый Specialist управляет только своими Workers на ней', async () => {
  const node = { id: 'n1', name: 'Mac', home: '/Users/me', platform: 'darwin', harnesses: ['claude'], online: false };
  const nodes = [node, { ...node, id: 'n2', name: 'Linux', home: '/private' }];
  const { server, sessions, rpc, callTool, calls } = setup(undefined, undefined, undefined, undefined, nodes);
  servers.push(server);
  const create = sessions.create.bind(sessions);
  const task = { name: 'Project', message: 'go', folder: '/Users/me/project' };
  expect((await callTool(1, 'list')).data.nodes).toEqual(nodes);
  expect((await callTool(1, 'send', { ...task, node: 'unknown' })).isError).toBe(true);
  const queued = (await callTool(1, 'send', { ...task, node: 'Mac' })).data;
  expect(queued.status).toBe('queued');
  expect(calls).toHaveLength(0);
  const spec = queued.id;
  node.online = true;
  sessions.resumePending();
  expect(calls).toHaveLength(1);
  expect((await callTool(1, 'list')).data.sessions).toMatchObject([{ id: spec, node_id: 'n1' }]);
  expect((await callTool(1, 'send', { ...task, id: spec, node: 'Linux' })).isError).toBe(true);
  expect((await callTool(spec,'list')).data.resources).toBeUndefined();
  const tools = (await rpc(spec, 'tools/list')).body.result.tools;
  expect(tools.map((t: any) => t.name)).toEqual(['list', 'send', 'read', 'stop']);
  for (const name of ['request_secret', 'sudo_run', 'send_file', 'send_album', 'apps', 'publish_html', 'schedule_list', 'recall', 'skill_propose', 'hide']) {
    expect((await callTool(spec, name)).data).toContain('Неизвестный инструмент');
  }
  for (const extra of [{ node: 'Linux' }, { node: null }, { nodeId: null }, { worktree: true }]) {
    expect((await callTool(spec, 'send', { name: 'w', message: 'go', ...extra })).isError).toBe(true);
  }
  expect((await callTool(spec, 'delegate', { name: 'w', message: 'go' })).isError).toBe(true);
  const { id, queueId } = (await callTool(spec, 'send', { name: 'w', message: 'go', mode: 'follow_up' })).data;
  expect((await callTool(spec, 'read', { id, queueId })).data).toMatchObject({ id, queueId });
  expect((await callTool(spec, 'read', { id, queueId, raw: true })).isError).toBe(true);
  expect(sessions.get(id).info).toMatchObject({ node_id: 'n1', folder: task.folder });
  expect((await rpc(id, 'tools/list')).status).toBe(401);
  calls[1].start();
  calls[1].options.onEvent({ type: 'error', message: '/private' });
  expect((await callTool(spec, 'read', { id, raw: true })).isError).toBe(true);
  expect((await callTool(spec, 'read', { id })).data).toEqual([{ kind: 'user', text: 'go' }]);
  const local = await create({ parentId: 1, folder: '/private', harness: 'claude', model: 'opus', reasoning: null });
  expect((await callTool(spec, 'read', { id: local.id, queueId })).isError).toBe(true);
  expect((await callTool(spec, 'send', { id: local.id, mode: 'interrupt', message: 'go' })).isError).toBe(true);
  const listed = (await callTool(spec, 'list')).data;
  expect(listed.sessions.map((s: any) => s.id)).toEqual([id]);
  expect(JSON.stringify(listed)).not.toContain('/private');
  expect(listed.models).toEqual({});
  for (const name of ['send', 'read', 'stop']) {
    for (const target of [1, local.id]) expect((await callTool(spec, name, { id: target, message: 'go' })).isError).toBe(true);
  }
  expect((await callTool(spec, 'stop', { id })).isError).toBe(false);
  sessions.create = async () => { throw new Error('/private/secret'); };
  expect((await callTool(spec, 'send', task)).data).not.toContain('/private');
  sessions.create = settings => create({ ...settings, nodeId: null } as Parameters<Sessions["create"]>[0]);
  const before = calls.length;
  expect((await callTool(1, 'send', { ...task, node: 'Mac' })).isError).toBe(true);
  expect(calls.length).toBe(before);
});

test('MCP не ставит задание на отозванную Node по id старого треда', async () => {
  const nodes = [{ id: 'n', name: 'Mac', home: '/', platform: 'linux', harnesses: ['claude'], online: false }];
  const { server, callTool, sessions } = setup(undefined, undefined, undefined, undefined, nodes);
  servers.push(server);
  const task = { name: 'Project', message: 'go', node: 'Mac' };
  expect((await callTool(1, 'send', { ...task, folder: '' })).isError).toBe(true);
  const { id } = (await callTool(1, 'send', { ...task, folder: '/work' })).data;
  nodes.pop();
  expect((await callTool(1, 'send', { id, message: 'again' })).isError).toBe(true);
  expect((await callTool(1, 'delegate', { id, message: 'again', mode: 'follow_up' })).isError).toBe(true);
  expect(sessions.get(id).queue.length).toBe(1);
});

async function phone(playback?: Promise<void>, cameraFrame?: (owner:(message:object)=>void)=>Promise<string>) {
  const root = await mkdtemp(join(tmpdir(), 'call-task-'));
  const audio: string[] = [];
  const starts: object[] = [];
  let target: (message: object) => void;
  const speech = new Speech(message => target(message), async (text, _, send) => {
    await playback;
    send(text, 24000);
  });
  const env = setup(root, undefined, undefined, event => {
    if (event.type === 'speech_start') { starts.push(event); target = event.speechTarget; speech.start(); }
    if (event.type === 'speech_event') speech.event(event.event);
    if (event.type === 'speech_end') speech.end(event.interrupted);
  }, [], cameraFrame);
  const voice = new VoiceCalls(env.db, () => {});
  const socket = (msg:any) => { if (msg.type === 'speech_audio') audio.push(msg.data); };
  const cmd = {id:1, callId:crypto.randomUUID()};
  const parent = env.sessions.get(1);
  voice.start(cmd, socket);
  function say(key = crypto.randomUUID(), text = 'просьба') {
    parent.send(text, [], { voice: true, speechTarget: voice.target(cmd, socket), inputFiles: [], clientMessageId: key, callId: cmd.callId, ownerInput: true });
    return env.calls.at(-1)!;
  }
  return {...env, root, audio, starts, speech, cmd, voice, socket, say, parent,
    task: (args:object) => env.callTool(1, 'call_task', {...args}),
    async [Symbol.asyncDispose]() {
      env.server.stop(true);
      env.db.close();
      await rm(root, {recursive:true, force:true});
    },
  };
}

const startTask = {action:'start', message:'узнай прогноз'};
const flush = () => Bun.sleep(0);

for (const live of [true,false]) test('MCP: причина блокировки возвращается один раз без возобновления поручения, steer='+live, async()=>{
  const {sessions,calls,db,callTool,server}=setup();
  servers.push(server);
  const main=sessions.get(1);
  main.send('Проверь доступ', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  calls[0].start();
  const root=main.requestSource;
  const specialist=(await callTool(1,'send',{name:'Проект',folder:'/tmp',message:'Проверка',
    mode:'follow_up',clientMessageId:crypto.randomUUID()})).data.id;
  calls[1].start();
  const step=sessions.get(specialist).requestSource;
  expect(db.query('SELECT owner,root FROM assignment_watch WHERE step=?').values(step)).toEqual([[specialist,root]]);
  const received:string[]=[];
  if (live) calls[0].options.onSteer!(async(text,dispatch)=>{dispatch();received.push(text);return 'accepted'});
  else {calls[0].answer('NO_REPLY');await flush()}
  const reason='Нет доступа, нужно подтверждение';
  calls[1].answer(reason);await flush();
  if (!live) {
    calls[2].start();
    received.push(calls[2].text);
    await callTool(1,'send',{id:specialist,message:'Запрещённое продолжение',mode:'follow_up',clientMessageId:crypto.randomUUID()});
    await flush();
  }
  expect(received).toHaveLength(1);
  expect(received[0]).toContain(reason);
  expect(db.query("SELECT session,parent,state FROM request_steps WHERE kind='report'").values()).toEqual([[1,step,'accepted']]);
  calls[live?0:2].answer('NO_REPLY');await flush();
  expect(calls).toHaveLength(live?2:3);
  expect(db.query('SELECT phase,step FROM assignment_watch').values()).toEqual([['blocked',step]]);
  expect(db.query('SELECT count(*) FROM pending_messages').values()).toEqual([[0]]);
});


test('call_task доступен только принятой реплике, повтор не создаёт второго Specialist, отчёт тихий до вопроса владельца', async () => {
  await using p = await phone();
  expect((await p.task(startTask)).isError).toBe(true);
  const key = crypto.randomUUID();
  const turn = p.say(key);
  expect((await p.task(startTask)).isError).toBe(true);
  turn.start();
  expect(turn.options.systemPrompt).toContain('call_task');
  const [a,b] = await Promise.all([p.task(startTask), p.task(startTask)]);
  expect(a).toEqual(b);
  expect(a.data).toEqual({taskId:2, status:'running'});
  expect(p.calls).toHaveLength(2);
  const child = p.calls[1];
  expect(child.options.systemPrompt).not.toContain('call_task');
  expect(child.options.folder.startsWith(p.root + '/call-')).toBe(true);
  expect((await p.callTool(2, 'call_task', startTask)).isError).toBe(true);
  child.start();
  child.answer('сырые данные');
  await flush();
  expect(p.audio).toEqual([]);
  turn.answer('принято');
  await flush();
  const report = p.calls[2];
  expect(report.text).toContain('сырые данные');
  report.start();
  expect((await p.task(startTask)).isError).toBe(true);
  report.options.onEvent({type:'assistant', message:{content:[{type:'text', text:'черновик'}]}});
  report.answer('Будет дождь.');
  await flush();
  expect(p.starts).toHaveLength(1);
  expect(p.audio).toEqual([]);
  p.say(key);
  expect(p.calls).toHaveLength(3);
  const question = p.say(crypto.randomUUID(), 'Что в последнем отчёте?');
  expect(question.text).toContain('сырые данные');
  question.start();
  question.options.onEvent({type:'assistant', message:{content:[{type:'text', text:'Будет дождь.'}]}});
  question.answer('Будет дождь.');
  await flush();
  expect(p.audio).toEqual(['Будет дождь.']);
});

test('тихий отчёт не прерывает синтез ответа на реплику владельца', async () => {
  const playback = Promise.withResolvers<void>();
  await using p = await phone(playback.promise);
  const turn = p.say();
  turn.start();
  await p.task(startTask);
  p.calls[1].start();
  turn.options.onEvent({type:'assistant', message:{content:[{type:'text', text:'Передал.'}]}});
  turn.answer('Передал.');
  await flush();
  p.calls[1].answer('данные');
  await flush();
  p.calls[2].start();
  p.calls[2].answer('Готово.');
  await flush();
  expect(p.audio).toEqual([]);
  playback.resolve();
  await flush();
  expect(p.audio).toEqual(['Передал.']);
});

test('после mute отчёт не возобновляет синтез', async () => {
  await using p = await phone();
  const turn = p.say();
  turn.start();
  await p.task(startTask);
  p.calls[1].start();
  p.speech.stop();
  turn.answer('принято');
  await flush();
  p.calls[1].answer('данные');
  await flush();
  p.calls[2].start();
  p.calls[2].answer('Готово.');
  await flush();
  expect(p.starts).toHaveLength(1);
  expect(p.audio).toEqual([]);
});

test('update заменяет задание, поздний результат и повтор cancel не запускают отчёт', async () => {
  await using p = await phone();
  const first = p.say();
  first.start();
  const {taskId} = (await p.task(startTask)).data;
  const child = p.calls[1];
  child.start();
  first.answer('ок');
  await flush();
  const second = p.say();
  second.start();
  expect(p.sessions.authorizeMcp(1, 'Bearer ' + first.options.mcpToken)).toBe(false);
  expect((await p.task({action:'status', taskId:1})).isError).toBe(true);
  expect((await p.task({action:'update', taskId, message:'на завтра'})).isError).toBe(false);
  expect(child.options.stop.aborted).toBe(true);
  child.answer('устарело');
  await flush();
  const latest = p.calls[3];
  expect(latest.text).toEndWith('на завтра');
  expect(latest.text).not.toContain('устарело');
  latest.start();
  second.answer('ок');
  await flush();
  const third = p.say();
  third.start();
  expect((await p.task({action:'cancel', taskId})).data.status).toBe('cancelling');
  latest.answer('поздно');
  await flush();
  expect((await p.task({action:'cancel', taskId})).data.status).toBe('cancelled');
  third.answer('ок');
  await flush();
  expect(p.calls).toHaveLength(5);
});

test('после закрытия отчёт остаётся в чате, тот же сокет в новом звонке не получает звук или доступ', async () => {
  await using p = await phone();
  const first = p.say();
  first.start();
  const {taskId} = (await p.task(startTask)).data;
  p.calls[1].start();
  first.answer('ок');
  await flush();
  p.voice.close(p.socket);
  p.cmd.callId = crypto.randomUUID();
  p.voice.start(p.cmd, p.socket);
  const next = p.say();
  next.start();
  expect((await p.task({action:'cancel', taskId})).isError).toBe(true);
  expect((await p.callTool(1, 'list')).data.sessions).toEqual([]);
  for (const name of ['read', 'stop', 'send', 'delegate']) {
    expect(await p.callTool(1, name, {id:taskId, message:'замена'})).toMatchObject({isError:true, data:expect.stringContaining('Нет доступа')});
  }
  expect(p.calls[1].options.stop.aborted).toBe(false);
  p.calls[1].answer('отчёт');
  next.answer('ок');
  await flush();
  const report = p.calls[3];
  report.start();
  expect(p.sessions.chatHistory(1, 1)[0]).toMatchObject({kind:'report', text:'отчёт'});
  report.answer('итог');
  await flush();
  expect(p.audio).toEqual([]);
});

test('перезапуск при отмене не возобновляет Specialist и не принимает исходную реплику повторно', async () => {
  await using p = await phone();
  const key = crypto.randomUUID();
  const first = p.say(key);
  first.start();
  const {taskId} = (await p.task(startTask)).data;
  p.calls[1].start();
  p.calls[1].options.onSessionId('existing');
  first.answer('ок');
  await flush();
  p.say().start();
  expect((await p.task({action:'cancel', taskId})).data.status).toBe('cancelling');
  const launched: string[] = [];
  const restored = new Sessions(p.db, {
    turns:{claude:async (_, text) => { launched.push(text); return false; }},
    onEvent() {}, onChange() {}, checkModel: async () => {},
  });
  const calls = new VoiceCalls(p.db, () => {});
  restored.load(p.root);
  restored.resumePending();
  expect(restored.get(taskId).info.status).toBe('stopped');
  expect(() => calls.start(p.cmd, p.socket)).toThrow();
  restored.get(1).send('просьба', [], { voice: true, inputFiles: [], clientMessageId: key, callId: p.cmd.callId });
  expect(launched).toEqual([]);
});

for (const withReceipt of [false, true]) test('HTTP send не запускает Specialist, если звонок закрыт во время создания, UUID=' + withReceipt, async () => {
  await using p = await phone();
  p.say().start();
  const check = p.sessions.check.bind(p.sessions);
  p.sessions.check = async (...args) => {
    await check(...args);
    p.voice.close(p.socket);
  };
  const args = withReceipt ? creationRequest() : {name:'А', folder:'/tmp/a', message:'поздно'};
  const result = await p.callTool(1, 'send', args);
  expect(result.isError).toBe(true);
  expect(p.calls).toHaveLength(1);
  expect(p.sessions.list()).toHaveLength(1);
  expect(p.sessions.creatingChild(1)).toBe(false);
});

test('отказ HTTP send сохраняет работу, принятую созданной сессией из другого запроса', async () => {
  await using p = await phone();
  p.say().start();
  const create = p.sessions.create.bind(p.sessions);
  p.sessions.create = async settings => {
    const child = await create(settings);
    child.send('принятая задача');
    p.calls[1].start();
    p.voice.close(p.socket);
    return child;
  };
  const result = await p.callTool(1, 'send', {name:'А', folder:'/tmp/a', message:'поздно'});
  expect(result.isError).toBe(true);
  expect(p.sessions.list()).toHaveLength(2);
  expect(p.sessions.get(2).queue.length).toBe(0);
  expect(p.calls[1].options.stop.aborted).toBe(false);
});

test('закрытие звонка во время проверки модели исключает поздний запуск', async () => {
  await using p = await phone();
  p.say().start();
  const checking = p.sessions.callTasks.run(startTask);
  p.voice.close(p.socket);
  await expect(checking).rejects.toThrow('ход завершён');
  expect(p.sessions.list()).toHaveLength(1);
});

test('update отзывает уже поставленный в очередь отчёт, закрытие во время пересказа оставляет итог в чате', async () => {
  await using p = await phone();
  const first = p.say();
  first.start();
  const {taskId} = (await p.task(startTask)).data;
  p.calls[1].start();
  first.answer('ок');
  await flush();
  const second = p.say();
  second.start();
  p.calls[1].answer('устарело');
  await flush();
  expect(p.parent.queue.length).toBe(1);
  expect((await p.task({action:'update', taskId, message:'на завтра'})).isError).toBe(false);
  expect(p.parent.queue.length).toBe(0);
  second.answer('ок');
  p.calls[3].start();
  p.calls[3].answer('новый результат');
  await flush();
  const report = p.calls[4];
  expect(report.text).toContain('новый результат');
  expect(report.text).not.toContain('устарело');
  report.start();
  p.voice.close(p.socket);
  p.cmd.callId = crypto.randomUUID();
  p.voice.start(p.cmd, p.socket);
  const starts = p.starts.length;
  report.answer('Завтра снег.');
  await flush();
  expect(p.starts).toHaveLength(starts);
  expect(p.sessions.chatHistory(1, 1)[0]).toMatchObject({kind:'agent', text:'Завтра снег.'});
  expect(p.audio).toEqual([]);
});

test('дословное эхо отчёта, NO_REPLY и прерванный пересказ не озвучиваются', async () => {
  for (const answer of ['сырой отчёт', 'NO_REPLY', 'прерванный ответ']) {
    await using p = await phone();
    const first = p.say();
    first.start();
    await p.task(startTask);
    p.calls[1].start();
    first.answer('ок');
    p.calls[1].answer('сырой отчёт');
    await flush();
    const report = p.calls[2];
    report.start();
    if (answer === 'прерванный ответ') p.parent.interrupt();
    report.answer(answer);
    await flush();
    expect(p.audio).toEqual([]);
  }
});

test('для call_task нужны UUID исходной реплики и свой Specialist, обычный чат и прерванный ход исключены', async () => {
  await using p = await phone();
  p.parent.send('текст');
  expect(p.calls[0].options.systemPrompt).not.toContain('call_task');
  p.calls[0].start();
  expect((await p.task(startTask)).isError).toBe(true);
  p.calls[0].answer('ок');
  await flush();
  p.parent.send('без UUID', [], { voice: true, speechTarget: p.voice.target(p.cmd, p.socket), inputFiles: [], callId: p.cmd.callId });
  p.calls[1].start();
  expect((await p.task(startTask)).isError).toBe(true);
  p.calls[1].answer('ок');
  await flush();
  const foreign = await p.sessions.create({harness:'claude', model:'opus', reasoning:null, folder:p.root, parentId:1});
  const first = p.say();
  first.start();
  for (const action of ['status', 'update', 'cancel']) {
    expect((await p.task({action, taskId:foreign.id, ...(action === 'update' && {message:'замена'})})).isError).toBe(true);
  }
  expect(foreign.info.status).toBe('idle');
  const {taskId} = (await p.task(startTask)).data;
  expect((await p.task({action:'status', taskId})).data).toEqual({taskId, status:'running'});
  expect((await p.task({action:'status', taskId:String(taskId)})).isError).toBe(true);
  p.parent.interrupt();
  expect((await p.task({action:'status', taskId})).isError).toBe(true);
  first.end(false);
  await flush();
  p.say().start();
  expect((await p.task(startTask)).data.taskId).toBeGreaterThan(taskId);
});

test('голосовой ход получает права чата только на время принятой реплики', async () => {
  await using p = await phone();
  const names = async () => (await p.rpc(1, 'tools/list')).body.result.tools.map((t:any) => t.name);
  const chat = await names();
  const turn = p.say();
  expect(await names()).toEqual(['call_task']);
  turn.start();
  expect(await names()).toEqual(chat.filter((name:string) => name !== 'skill_propose' && name !== 'begin_delegation' && name !== 'commitments' && name !== 'change_model' && name !== 'job_start' && name !== 'job_read' && name !== 'memory_propose'));
  expect((await p.callTool(1, 'list')).isError).toBe(false);
  p.voice.close(p.socket);
  expect(p.parent.callSource).toBeUndefined();
  expect(await names()).toEqual(['call_task']);
  const internal = createDispatcher(p.sessions, { listModels: async () => [] });
  expect(internal.schemas().map(t => t.name)).toEqual(chat.filter((name:string) => name !== 'begin_delegation' && name !== 'commitments' && name !== 'change_model' && name !== 'job_start' && name !== 'job_read' && name !== 'memory_propose').map((name:string) => name === 'skill_propose' ? 'auto_skill' : name));
  expect((await internal.execute('list', {})).sessions).toEqual([]);
  expect((await p.callTool(1, 'list')).isError).toBe(true);
  expect((await p.task(startTask)).isError).toBe(true);
  turn.answer('ок');
  await flush();
  expect((await p.callTool(1, 'list')).isError).toBe(true);
  p.parent.send('текст');
  p.calls.at(-1)!.start();
  expect(await names()).toEqual(chat);
  expect((await p.callTool(1, 'list')).isError).toBe(false);
});

test('экспериментальный чат и звонок не наследуют инструменты и токены друг друга', async () => {
  await using p = await phone();
  p.sessions.setExperimentalMode(true);
  const names = async () => (await p.rpc(1, 'tools/list')).body.result.tools.map((t:any) => t.name);
  p.parent.send('текст');
  const chat = p.calls[0];
  chat.start();
  expect(await names()).toContain('reply_to_user');
  chat.answer('ответ');
  await flush();

  const voice = p.say();
  voice.start();
  expect(p.sessions.authorizeMcp(1, 'Bearer ' + chat.options.mcpToken)).toBe(false);
  expect(await names()).toContain('send');
  expect(voice.options.systemPrompt).not.toContain('reply_to_user');
  expect((await p.callTool(1, 'reply_to_user', {text:'скрытый ответ'})).isError).toBe(true);
  voice.answer('ок');
  await flush();

  p.parent.send('ещё');
  const next = p.calls.at(-1)!;
  next.start();
  expect(p.sessions.authorizeMcp(1, 'Bearer ' + voice.options.mcpToken)).toBe(false);
  expect(await names()).toContain('reply_to_user');
  next.answer('готово');
  await flush();
});

test('MCP повторно проверяет токен и источник после чтения тела запроса', async () => {
  await using p = await phone();
  const first = p.say();
  first.start();
  const headers = {host:p.server.url.host, authorization:'Bearer ' + first.options.mcpToken};
  const url = p.server.url + 'mcp/1';
  function delayed(method:string, name?:string) {
    let stream!: ReadableStreamDefaultController;
    const body = new ReadableStream({start(controller) { stream = controller; }});
    const req = new Request(url, {method:'POST', headers, body});
    const response = p.server.fetch(req);
    return async () => {
      stream.enqueue(Buffer.from(JSON.stringify({id:1, method, params:{name, arguments:startTask}})));
      stream.close();
      return await response;
    };
  }
  const list = delayed('tools/list');
  const stop = delayed('tools/call', 'stop');
  const task = delayed('tools/call', 'call_task');
  const read = delayed('tools/call', 'list');
  first.answer('ок');
  await flush();
  p.parent.send('текст');
  const chat = p.calls.at(-1)!;
  chat.start();
  expect((await read()).status).toBe(401);
  expect(p.sessions.authorizeMcp(1, headers.authorization)).toBe(false);
  chat.answer('ок');
  await flush();
  p.say().start();
  for (const finish of [list, stop, task]) expect((await finish()).status).toBe(401);
  for (const method of ['tools/list', 'tools/call']) {
    const res = await fetch(url, {method:'POST', headers, body:JSON.stringify({id:1, method, params:{name:'list'}})});
    expect(res.status).toBe(401);
  }
});

test('срочное текстовое сообщение возвращает инструменты чата после голосового хода', async () => {
  await using p = await phone();
  const turn = p.say();
  turn.start();
  p.parent.send('текст', [], { immediate: true });
  expect((await p.callTool(1, 'list')).isError).toBe(true);
  turn.end(false);
  await flush();
  p.calls[1].start();
  expect((await p.callTool(1, 'list')).isError).toBe(false);
});

test('reply_to_user привязан к принятому ходу Secretary, история и уведомление не дублируются', async () => {
  const { server, sessions, calls, rpc, callTool, db, delivered } = setup();
  servers.push(server);
  const main = sessions.get(1);
  expect(sessions.experimentalMode).toBe(false);
  expect(() => sessions.setExperimentalMode('true')).toThrow();
  sessions.setExperimentalMode(true);
  main.send('вопрос');
  const token = calls[0].options.mcpToken;
  const reply = (text: string) => callTool(1, 'reply_to_user', { text });
  expect((await reply('рано')).isError).toBe(true);
  calls[0].start();
  expect((await rpc(1, 'tools/list')).body.result.tools.some((t: any) => t.name === 'reply_to_user')).toBe(true);
  for (const text of [' ', ' NO_REPLY', '[report #2 claude /tmp] текст']) expect((await reply(text)).isError).toBe(true);
  expect((await callTool(1, 'reply_to_user', { text: 'нет', id: 2 })).isError).toBe(true);
  const child = await sessions.create({folder:'/tmp', parentId:1, harness:'claude', model:'m', reasoning:null});
  expect((await callTool(child.id, 'reply_to_user', {text:'нет'})).isError).toBe(true);
  expect((await reply(' **ответ** ')).isError).toBe(false);
  expect(delivered).toEqual([{type:'secretary_reply', replySource:'tool', text:'ответ', cursor:expect.any(Number)}]);
  await reply('**ответ**');
  calls[0].answer('внутренний финал');
  await Bun.sleep(0);
  expect((await reply('поздно')).isError).toBe(true);
  sessions.setExperimentalMode(false);
  const agents = () => sessions.chatHistory(1, 50).filter(m => m.kind === 'agent').map(m => m.text);
  expect(agents()).toEqual(['**ответ**']);
  expect(delivered).toHaveLength(1);
  sessions.setExperimentalMode(true);
  main.send('ещё');
  calls[1].start();
  expect(sessions.authorizeMcp(1, 'Bearer ' + token)).toBe(false);
  const failWrite = "CREATE TRIGGER fail BEFORE INSERT ON events WHEN json_extract(NEW.json,'$.type')='owner_reply' BEGIN SELECT RAISE(FAIL,'disk'); END";
  db.run(failWrite);
  expect((await reply('ответ')).data).toMatchObject({delivered:false,replyId:expect.any(String)});
  db.run('DROP TRIGGER fail');
  calls[1].answer('запасной ответ');
  await Bun.sleep(650);
  expect(agents()).toEqual(['**ответ**', 'ответ']);
  expect(delivered).toHaveLength(2);

  main.send('ещё раз');
  calls[2].start();
  expect((await reply('проверяю')).isError).toBe(false);
  db.run(failWrite);
  expect((await reply('не потерять')).data).toMatchObject({delivered:false,replyId:expect.any(String)});
  db.run('DROP TRIGGER fail');
  calls[2].answer('NO_REPLY');
  await Bun.sleep(650);
  expect(agents().slice(-2)).toEqual(['проверяю', 'не потерять']);
  expect(delivered).toHaveLength(4);
  expect(new Set(delivered.map(e => e.cursor)).size).toBe(4);
  expect(delivered.every(e => Number.isSafeInteger(e.cursor))).toBe(true);
});

test('после успешной отправки финал не обходит отказ инструмента', async () => {
  const { server, sessions, calls, callTool, delivered } = setup();
  servers.push(server);
  sessions.setExperimentalMode(true);
  for (const [i, final] of ['часть 2', 'внутренний финал'].entries()) {
    sessions.get(1).send('вопрос');
    calls[i].start();
    await callTool(1, 'reply_to_user', { text: 'часть 1' });
    expect((await callTool(1, 'reply_to_user', { text: 'часть 2', extra: true })).isError).toBe(true);
    calls[i].answer(final);
    await Bun.sleep(0);
  }
  expect(delivered.map(e => e.text)).toEqual(['часть 1', 'часть 1']);
  expect(sessions.chatHistory(1, 50).filter(m => m.kind === 'agent').map(m => m.text))
    .toEqual(['часть 1', 'часть 1']);
});

test('HTTP и внутренний Secretary используют общие схемы и проверяют маршрут квитанций', async () => {
  const p = setup();
  servers.push(p.server);
  const d = createDispatcher(p.sessions, { listModels: async () => [] });
  const http = (await p.rpc(1, 'tools/list')).body.result.tools;
  const internal = d.schemas();
  expect(internal.filter(t => t.name !== 'auto_skill')).toEqual(http.filter((t:any) => t.name !== 'skill_propose' && t.name !== 'begin_delegation' && t.name !== 'commitments' && t.name !== 'change_model' && t.name !== 'job_start' && t.name !== 'job_read' && t.name !== 'memory_propose'));
  expect(internal.some(t => t.name === 'auto_skill')).toBe(true);
  await expect(d.execute('skill_propose', {name:'manual',content:'x',reason:'y'})).rejects.toThrow('Неизвестный инструмент');
  expect((await p.callTool(1,'auto_skill',{text:'Сводка выполненных за вчера'})).isError).toBe(true);
  expect(d.schemas().some(t => t.name === 'camera_frame')).toBe(false);
  await expect(d.execute('camera_frame', {})).rejects.toThrow();
  const camera = createDispatcher(p.sessions, { cameraFrame: async () => '/tmp/frame' });
  expect(await camera.execute('camera_frame', {})).toEqual({path:'/tmp/frame'});
  const {id} = await d.execute('send', {name:'А', folder:'/tmp/a', message:'старт'});
  p.calls[0].start();
  expect((await d.execute('list', {})).sessions).toEqual((await p.callTool(1, 'list')).data.sessions);
  const args = {id, message:'очередь', clientMessageId:crypto.randomUUID()};
  const sent = await p.callTool(1, 'send', args);
  expect(sent.data.queueId).toBeGreaterThan(0);
  await expect(d.execute('send', args)).rejects.toThrow('уже использован');
  expect((await p.callTool(1, 'send', args)).data).toEqual(sent.data);
  expect(p.sessions.get(id).queue.list().filter(m => m.id === sent.data.queueId)).toHaveLength(1);
  p.db.query('UPDATE message_receipts SET pending_id = NULL WHERE id = ?').run(args.clientMessageId);
  await expect(d.execute('send', args)).rejects.toThrow('уже использован');
  expect((await p.callTool(1, 'send', args)).data).toEqual({...sent.data, queueId:null});
  expect(p.sessions.get(id).queue.list().filter(m => m.clientMessageId === args.clientMessageId)).toHaveLength(1);
  await expect(d.execute('send', {...args, clientMessageId:'bad'})).rejects.toThrow();
  expect((await d.execute('send', {id, message:'без UUID'}))).not.toHaveProperty('queueId');
  expect(await d.execute('read', {id})).toEqual((await p.callTool(1, 'read', {id})).data);
  const worker = (await p.callTool(id, 'send', {name:'Б', message:'задача'})).data.id;
  for (const name of ['read','send','stop']) {
    const input = {id:worker, message:'чужой'};
    await expect(d.execute(name, input)).rejects.toThrow();
    expect((await p.callTool(1, name, input)).isError).toBe(true);
  }
  expect(await d.execute('stop', {id})).toEqual({ok:true});
  expect(p.calls[0].options.stop.aborted).toBe(true);
});

test('Secretary читает все заметки, Specialist только свои, запись в своей сессии', async () => {
  const p = setup();
  servers.push(p.server);
  const d = createDispatcher(p.sessions);
  const {id} = await d.execute('send', {name:'А', folder:'/tmp/a', message:'старт'});
  const own = await d.execute('note_save', {text:'личное'});
  expect((await p.callTool(id, 'note_get', {id:own.id})).isError).toBe(true);
  expect((await p.callTool(id, 'note_save', {id:own.id, text:'замена'})).isError).toBe(true);
  expect((await p.callTool(id, 'note_list')).data).toEqual([]);
  const note = (await p.callTool(id, 'note_save', {text:'проект'})).data;
  expect(await d.execute('note_get', {id:note.id})).toMatchObject({text:'проект',session_id:id});
  expect(await d.execute('note_list', {})).toHaveLength(2);
  await expect(d.execute('note_save', {id:note.id,text:'замена'})).rejects.toThrow();
});

test('HTTP MCP запрашивает кадр только у владельца принятой голосовой реплики',async()=>{
  const owners:unknown[] = [];
  await using p = await phone(undefined, async owner => { owners.push(owner); return '/tmp/frame'; });
  const frame = () => p.callTool(1,'camera_frame');
  expect((await frame()).isError).toBe(true);
  const turn = p.say();
  expect((await frame()).isError).toBe(true);
  turn.start();
  expect((await frame()).data).toEqual({path:'/tmp/frame'});
  p.voice.close(p.socket);
  expect((await frame()).isError).toBe(true);
  expect(owners).toEqual([p.socket]);
  turn.answer('ок');
  await flush();
});

test('send не игнорирует UUID при создании или отправке Worker', async()=>{
  const p = setup();
  servers.push(p.server);
  const create = {name:'Тест',folder:'/tmp',message:'задача'};
  const clientMessageId = crypto.randomUUID();
  expect((await p.callTool(1,'send',{...create,clientMessageId})).isError).toBe(true);
  expect(p.sessions.list()).toHaveLength(1);
  const specialist = (await p.callTool(1,'send',create)).data.id;
  const worker = (await p.callTool(specialist,'send',{name:'Тест',message:'задача'})).data.id;
  expect((await p.callTool(specialist,'send',{id:worker,message:'другое',clientMessageId})).isError).toBe(true);
  expect(p.sessions.get(worker).queue.list().some(m=>m.text==='другое')).toBe(false);
});

test('memory_search выбирает область по токену, не принимает чужую область и не меняет факты', async () => {
  const env = setup();
  servers.push(env.server);
  const {Memory} = await import('./memory');
  const {facts} = env.sessions;
  const {scope} = facts.view(1);
  facts.save({id:1, scope, key:'отчёт', value:'PRIVATE', version:0}, new Memory('/nonexistent'));
  const s = await env.sessions.create({harness:'claude',model:'opus',reasoning:null,folder:'/tmp'});
  expect((await env.callTool(s.id,'memory_search',{query:'отчёт',scope,id:1})).data).toEqual([]);
  expect((await env.callTool(1,'memory_search',{query:'отчёт'})).data[0].value).toBe('PRIVATE');
  expect((await env.callTool(1,'factForget',{id:1,scope,key:'отчёт',version:1})).isError).toBeTrue();
});

test('звонок не принимает ручные и автоматические предложения', async () => {
  await using p = await phone();
  const turn = p.say(crypto.randomUUID(),'Считай только готовые по дате завершения');
  turn.start();
  for (const args of [{auto:{}}, {name:'test',content:'x',reason:'y'}])
    expect((await p.callTool(1,'skill_propose',args)).isError).toBe(true);
  expect((await p.callTool(1,'auto_skill',{})).isError).toBe(true);
  turn.answer('ок');
  await flush();
});

for (const path of ['codex', 'claude', 'acp', 'anonymous-acp', 'exception']) test('проектная память не попадает в события и read(raw): ' + path, async () => {
  const events: unknown[] = [];
  const { sessions, db, server, calls, callTool } = setup(undefined, undefined, undefined, event => events.push(event));
  servers.push(server);
  const target = await sessions.create({folder:'/tmp', parentId:1, harness:'claude', model:'opus', reasoning:null});
  const id = target.id;
  const { Memory } = await import('./memory');
  const marker = 'PROJECT_PRIVATE_123';
  sessions.facts.save({id, scope:sessions.facts.view(id).scope, key:'поставка', value:marker, version:0}, new Memory('/nonexistent'));
  target.send(path === 'exception' ? 'поставка' : 'вопрос');
  const turn = calls[0];
  turn.start();
  if (path === 'exception') {
    expect(turn.text).toContain(marker);
    turn.fail(new Error('CLI: ' + turn.text));
  } else {
    const { data } = await callTool(id, 'memory_search', { query:'поставка' });
    expect(data[0].value).toBe(marker);
    const content = [{type:'text', text:JSON.stringify(data)}];
    const emit = turn.options.onEvent;
    if (path === 'codex') {
      emit({method:'item/completed', params:{item:{type:'mcpToolCall', server:'secretary', tool:'memory_search', result:{content, structuredContent:data}}}});
    } else if (path === 'claude') {
      emit({type:'assistant', message:{content:[{type:'tool_use', name:'mcp__secretary__memory_search', id:'tool1'}]}});
      emit({type:'user', message:{content:[{type:'tool_result', tool_use_id:'tool1', content}]}, tool_use_result:data});
    } else {
      if (path === 'acp') emit({method:'session/update',params:{update:{sessionUpdate:'tool_call',toolCallId:'tool1',title:'memory_search'}}});
      emit({method:'session/update',params:{update:{sessionUpdate:'tool_call_update', toolCallId:'tool1', rawOutput:data, content}}});
    }
    turn.answer('Проверено');
  }
  await Bun.sleep(0);
  const raw = await callTool(1,'read',{id,raw:true,limit:100});
  expect(raw.isError).toBe(false);
  expect(JSON.stringify(raw.data)).toContain(path === 'exception' ? 'error' : 'Проверено');
  expect(JSON.stringify(raw.data)).not.toContain(marker);
  expect(JSON.stringify(events)).not.toContain(marker);
  expect(db.query('SELECT count(*) FROM events WHERE instr(json, ?) > 0').values(marker)).toEqual([[0]]);
});

for (const explicit of [false, true])
for (const mode of [false, true]) test('MCP ping возвращает один отчёт от отдельной Node без подписки на личный чат, reply_to_user=' + mode + ', follow_up=' + explicit, async () => {
  const node = {id:'mac', name:'MacBook Air', home:'/Users/test', platform:'darwin', harnesses:['codex'], online:true};
  const {server, sessions, calls, callTool, delivered} = setup(undefined, undefined, undefined, undefined, [node]);
  servers.push(server);
  sessions.setExperimentalMode(mode);
  const mac = await sessions.create({folder:'/Users/test', nodeId:node.id, harness:'codex', model:'test', reasoning:null});
  const main = sessions.get(1);
  main.send('проверка');
  calls[0].start();
  const reply = await callTool(1, 'send', {id:mac.id, message:'ping', ...(explicit && {mode:'follow_up'})});
  expect(reply.data).toEqual({id:mac.id, status:'running',
    ...(explicit && {mode:'follow_up', queueId:expect.any(Number), delivery:'dispatching'})});
  expect(calls[1].text).toBe('ping');
  calls[1].start();
  if (explicit) expect(mac.deliveryStatus(reply.data.queueId)).toBe('accepted');
  calls[1].options.onEvent({method:'item/completed', params:{item:{type:'agentMessage', phase:'final_answer', text:'pong'}}});
  calls[1].options.onEvent({method:'turn/completed', params:{turn:{status:'completed'}}});
  calls[1].end(true);
  await Bun.sleep(0);
  expect(main.queue.list()).toMatchObject([{report:{id:mac.id}, reportText:'pong'}]);
  node.online = false;
  node.online = true;
  sessions.resumePending(node.id);
  calls[0].answer('NO_REPLY');
  await Bun.sleep(0);
  expect(delivered).toMatchObject(mode ? [] : [{text:'Сейчас разберусь.'}]);
  expect(calls[2].text).toContain(`[report #${mac.id} codex /Users/test] pong`);
  calls[2].start();
  calls[2].answer('NO_REPLY');
  await Bun.sleep(0);
  expect(mac.info.parent_id).toBeNull();
  mac.send('личный вопрос');
  calls[3].start();
  calls[3].answer('личный ответ');
  await Bun.sleep(0);
  expect(calls).toHaveLength(4);
  expect(sessions.chatHistory(1, 50).filter(m => m.kind === 'report')).toMatchObject([{text:'pong'}]);
  expect(delivered).toHaveLength(mode ? 0 : 1);
});

for (const mode of [false,true]) test('делегирование с NO_REPLY оставляет один ответ в истории, режим reply_to_user='+mode, async()=>{
  const {db,sessions,server,calls,callTool,delivered} = setup();
  servers.push(server);
  sessions.setExperimentalMode(mode);
  const target = await sessions.create({folder:'/tmp',name:'Планировщик',parentId:1,harness:'claude',model:'opus',reasoning:null});
  target.send('занят');
  calls[0].start();
  const main = sessions.get(1);
  main.send('План геонапоминаний');
  main.send('Иконку поменять. Дал');
  for (const index of [1,2]) {
    const turn = calls[index];
    turn.start();
    const response = await callTool(1,'send',{id:target.id,message:'скрытое поручение'});
    expect(response.data.status).toBe('queued');
    for (const [phase,text] of [['commentary','служебный комментарий'],['final_answer','NO_REPLY']]) {
      turn.options.onEvent({method:'item/completed',params:{item:{type:'agentMessage',phase,text}}});
    }
    turn.options.onEvent({method:'turn/completed',params:{turn:{status:'completed'}}});
    turn.end(true);
    await Bun.sleep(0);
    expect(delivered).toHaveLength(mode ? 0 : index);
  }
  const visible = () => chatPage(db,1).messages.filter(m=>m.kind==='agent' && !m.progress);
  const messages = visible();
  expect(messages.map(m=>m.text)).toEqual(Array(2).fill('Сейчас разберусь.'));
  expect(visible()).toEqual(messages);
  expect(delivered.map(m=>m.cursor)).toEqual(mode ? [] : messages.map(m=>m.cursor));
  expect(new Set(messages.map(m=>m.cursor)).size).toBe(2);
});

for (const mode of [false,true]) test('делегирование не дублирует обычный ответ и не озвучивает тихий отчёт, reply_to_user='+mode, async()=>{
  const {sessions,server,calls,callTool,delivered} = setup();
  servers.push(server);
  sessions.setExperimentalMode(mode);
  const main = sessions.get(1);
  main.send('поручение');
  calls[0].start();
  const child = await callTool(1,'send',{name:'Тест',folder:'/tmp',message:'тест'});
  if (mode) await callTool(1,'reply_to_user',{text:'Уже передал'});
  calls[0].answer(mode?'NO_REPLY':'Уже передал');
  await Bun.sleep(0);
  main.enqueueScheduled('[report #2 claude /tmp] внутренний отчёт');
  calls[2].start();
  expect((await callTool(1,'begin_delegation',{text:'Лишняя'})).isError).toBe(true);
  await callTool(1,'send',{id:child.data.id,message:'уточнение'});
  calls[2].answer('NO_REPLY');
  await Bun.sleep(0);
  expect(delivered.map(m=>m.text)).toEqual(mode ? [] : ['Сейчас разберусь.']);
  expect(sessions.chatHistory(1,20).filter(m=>m.kind==='agent').map(m=>m.text)).toEqual(['Сейчас разберусь.']);
});

test('делегирование показывает начальную реплику и безопасную ошибку, не раскрывает аргументы', async()=>{
  const {sessions,server,calls,callTool,delivered} = setup();
  servers.push(server);
  const main = sessions.get(1);
  main.send('сделай');
  calls[0].start();
  const target = await callTool(1,'send',{name:'Код доступа 123456',folder:'/tmp',message:'секретный текст'});
  calls[0].answer('NO_REPLY');
  await Bun.sleep(0);
  expect(delivered[0]?.text).toBe('Сейчас разберусь.');
  main.send('отправь ещё');
  calls[2].start();
  expect((await callTool(1,'send',{id:999,message:'секретный текст'})).isError).toBe(true);
  calls[2].answer('NO_REPLY');
  await Bun.sleep(0);
  expect(delivered.map(m=>m.text)).toEqual(['Сейчас разберусь.', 'Сейчас разберусь.', 'Специалист #999 — ошибка отправки.']);
});

test('одно подтверждение сохраняет разные исходы для одного адресата и число отказов без id', async () => {
  const { sessions, server, calls, callTool, delivered } = setup();
  servers.push(server);
  sessions.get(1).send('серия');
  calls[0].start();
  const { data: { id } } = await callTool(1, 'send', { name: 'Код доступа 123456', folder: '/tmp', message: 'первое' });
  for (const args of [{ id }, {}, {}]) {
    expect((await callTool(1, 'send', { ...args, message: '' })).isError).toBe(true);
  }
  calls[0].answer('NO_REPLY');
  await Bun.sleep(0);
  expect(delivered.map(m => m.text)).toEqual([
    'Сейчас разберусь.', `Специалист #${id} — ошибка отправки. Делегирование — ошибка отправки (×2).`,
  ]);
});

for (const mode of [false, true]) test('сбой и промежуточный NO_REPLY не дают квитанцию, reply_to_user=' + mode, async () => {
  const { sessions, server, calls, callTool, delivered } = setup();
  servers.push(server);
  sessions.setExperimentalMode(mode);
  for (const scenario of ['commentary', 'failed', 'abort']) {
    sessions.get(1).send('тест');
    const turn = calls.at(-1)!;
    turn.start();
    expect((await callTool(1, 'send', { name: scenario, folder: '/tmp', message: 'тест' })).isError).toBe(false);
    const phase = scenario === 'commentary' ? 'commentary' : 'final_answer';
    turn.options.onEvent({method:'item/completed', params:{item:{type:'agentMessage', phase, text:'NO_REPLY'}}});
    const status = scenario === 'failed' ? 'failed' : 'completed';
    turn.options.onEvent({method:'turn/completed', params:{turn:{status}}});
    turn.end(scenario !== 'abort');
    await Bun.sleep(0);
    expect(delivered.map(m => m.text)).toEqual(mode ? [] : Array(['commentary','failed','abort'].indexOf(scenario)+1).fill('Сейчас разберусь.'));
  }
});
test('после забывания факта read скрывает старый контекст и в raw, сохраняя новые события', async () => {
  const {Memory} = await import('./memory');
  const { db, sessions, server, calls, callTool } = setup();
  servers.push(server);
  const thread = await sessions.create({harness:'claude', model:'opus', reasoning:null, folder:'/tmp', name:'Проект'});
  const id = thread.id;
  const facts = sessions.facts;
  const target = {id, scope:facts.view(id).scope, key:'поставка'};
  facts.save({...target, value:'PRIVATE', version:0}, new Memory('/nonexistent'));
  thread.send('первый');
  calls[0].start();
  calls[0].answer('PRIVATE');
  await flush();
  facts.forget({...target, version:facts.view(id).facts[0].version});
  thread.send('второй');
  calls[1].start();
  calls[1].answer('PUBLIC');
  await flush();
  for (const raw of [false, true]) {
    const reply = await callTool(1, 'read', {id, raw});
    expect(JSON.stringify(reply.data)).toContain('PUBLIC');
    expect(JSON.stringify(reply.data)).not.toContain('PRIVATE');
  }
  expect(chatPage(db, id).messages.some(m => m.kind === 'agent' && m.text === 'PRIVATE')).toBe(true);
});

test('send и старый delegate(task) сохраняют формат без mode, явный mode возвращает квитанцию', async () => {
  const { server, callTool, rpc, calls } = setup();
  servers.push(server);
  const tools = (await rpc(1, 'tools/list')).body.result.tools;
  const schema = tools.find((t: any) => t.name === 'send').inputSchema.properties;
  expect(schema.mode.enum).toEqual(['follow_up', 'steer', 'interrupt']);
  expect(schema.clientMessageId.format).toBe('uuid');
  const spec = (await callTool(1, 'delegate', { name: 'S', folder: '/tmp', task: 'start' })).data;
  expect(spec).toEqual({ id: expect.any(Number), status: 'running' });
  expect(calls[0].text).toBe('start');
  calls[0].start();
  const id = spec.id;
  expect((await callTool(1, 'send', { id, message: 'later', immediate: false })).data).toEqual({ id, status: 'queued' });
  const request = { id, message: 'next', mode: 'follow_up', clientMessageId: crypto.randomUUID() };
  const receipt = (await callTool(1, 'send', request)).data;
  const { queueId } = receipt;
  expect(receipt).toMatchObject({ id, mode: 'follow_up', queueId: expect.any(Number), delivery: 'queued' });
  expect((await callTool(1, 'delegate', request)).data.queueId).toBe(queueId);
  expect((await callTool(1, 'read', { id, queueId })).data).toEqual({ id, queueId, delivery: 'queued' });
  expect((await callTool(1, 'send', { ...request, message: 'different' })).isError).toBe(true);
  for (const mode of ['steer', 'interrupt']) {
    expect((await callTool(1, 'send', { id, message: mode, mode })).data).toMatchObject({ id, mode, queueId: expect.any(Number) });
    expect(calls[0].options.interrupt.aborted).toBe(mode === 'interrupt');
  }
});

test('send проверяет параметры до создания, delegate не расширяет права', async () => {
  const { server, callTool, calls } = setup();
  servers.push(server);
  const task = { name: 'S', folder: '/tmp', message: 'go' };
  for (const extra of [{ mode: 'interrupt' }, { mode: 'steer' }, { immediate: true }, { clientMessageId: crypto.randomUUID() }]) {
    expect((await callTool(1, 'send', { ...task, ...extra })).isError).toBe(true);
  }
  expect(calls).toHaveLength(0);
  const { id, queueId } = (await callTool(1, 'send', { ...task, mode: 'follow_up' })).data;
  expect(queueId).toBeGreaterThan(0);
  for (const extra of [{ mode: null }, { mode: 'queue' }, { mode: ['steer'] }, { immediate: 1 }, { mode: 'interrupt', immediate: false },
    { mode: 'follow_up', clientMessageId: 'bad' }]) {
    expect((await callTool(1, 'send', { id, message: 'go', ...extra })).isError).toBe(true);
  }
  for (const value of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER]) {
    expect((await callTool(1, 'read', { id, queueId: value })).isError).toBe(true);
  }
  expect((await callTool(id, 'delegate', task)).isError).toBe(true);
  const worker = (await callTool(id, 'send', task)).data.id;
  expect((await callTool(1, 'delegate', { id: worker, message: 'go', mode: 'interrupt' })).isError).toBe(true);
  expect((await callTool(id, 'read', { id: worker, queueId })).isError).toBe(true);
  expect((await callTool(id, 'send', { id: worker, message: 'later', mode: 'follow_up' })).data.delivery).toBe('queued');
});

function creationRequest() {
  return { name: 'S', folder: '/tmp/project', message: 'start', mode: 'follow_up', clientMessageId: crypto.randomUUID() };
}

test('создание резервирует UUID до await, повтор не запускает вторую Session', async () => {
  const { sessions, server, callTool, calls } = setup();
  servers.push(server);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const create = sessions.create.bind(sessions);
  sessions.create = async settings => {
    entered.resolve();
    await resume.promise;
    return create(settings);
  };
  const request = creationRequest();
  const first = callTool(1, 'send', request);
  await entered.promise;
  try {
    expect((await callTool(1, 'send', request)).isError).toBe(true);
  } finally { resume.resolve(); }
  const { id, queueId } = (await first).data;
  expect(queueId).toBeGreaterThan(0);
  calls[0].start();
  const { message, ...rest } = request;
  expect((await callTool(1, 'delegate', { task: message, ...rest })).data).toMatchObject({ id, queueId, delivery: 'accepted' });
  for (const change of [{ message: 'other' }, { name: 'other' }, { folder: '/elsewhere' }, { model: 'other' }, { id }]) {
    expect((await callTool(1, 'send', { ...request, ...change })).isError).toBe(true);
  }
  expect((await callTool(id, 'send', request)).isError).toBe(true);
  expect(calls).toHaveLength(1);
  expect(sessions.list()).toHaveLength(2);
});

test('потеря ACK после enqueue: квитанция доступна после перезапуска и смены модели по умолчанию', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-create-'));
  const open = () => setup(root, undefined, undefined, undefined, [], undefined, join(root, 'state.db'));
  const request = creationRequest();
  try {
    setSpecialistModel(root, { harness: 'claude', model: 'opus', reasoning: null });
    const first = open();
    const create = first.sessions.create.bind(first.sessions);
    first.sessions.create = async settings => {
      const child = await create(settings);
      const send = child.sendDelegated.bind(child);
      child.sendDelegated = (...args) => {
        send(...args);
        throw new Error('lost ACK');
      };
      return child;
    };
    expect((await first.callTool(1, 'send', request)).isError).toBe(true);
    first.calls[0].start();
    const id = first.sessions.list().find(row => row.parent_id === 1)!.id;
    const queueId = first.sessions.get(id).events().find(e => e.type === 'user')!.queueId;
    first.server.stop(true);
    first.db.close();

    setSpecialistModel(root, { harness: 'codex', model: 'gpt', reasoning: 'high' });
    const next = open();
    try {
      expect((await next.callTool(1, 'send', request)).data).toMatchObject({ id, queueId, delivery: 'accepted' });
      expect(next.calls).toHaveLength(0);
      next.sessions.setHidden(id, true);
      expect((await next.callTool(1, 'send', request)).isError).toBe(true);
      next.sessions.delete(id);
      expect((await next.callTool(1, 'send', request)).isError).toBe(true);
      expect(next.sessions.list()).toHaveLength(1);
    } finally { next.server.stop(true); next.db.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('повтор после отказа проверки разрешён, после неопределённого create заблокирован', async () => {
  const { sessions, server, callTool } = setup();
  servers.push(server);
  const request = creationRequest();
  const check = sessions.check.bind(sessions);
  sessions.check = async () => { throw new Error('unavailable'); };
  expect((await callTool(1, 'send', request)).isError).toBe(true);
  sessions.check = check;
  expect((await callTool(1, 'send', request)).isError).toBe(false);
  const unknown = creationRequest();
  const create = sessions.create.bind(sessions);
  sessions.create = async settings => {
    await create(settings);
    throw new Error('lost result');
  };
  expect((await callTool(1, 'send', unknown)).isError).toBe(true);
  sessions.create = create;
  expect((await callTool(1, 'send', unknown)).isError).toBe(true);
  expect(sessions.list()).toHaveLength(3);
});

test('квитанция Node проверяет текущие права Specialist и Worker и привязку машины', async () => {
  const node = { id: 'n1', name: 'Mac', home: '/Users/me', platform: 'darwin', harnesses: ['claude'], online: false };
  const nodes = [node];
  const { server, callTool, sessions } = setup(undefined, undefined, undefined, undefined, nodes);
  servers.push(server);
  const request = { ...creationRequest(), node: node.name };
  const { id } = (await callTool(1, 'send', request)).data;
  const worker = creationRequest();
  const receipt = (await callTool(id, 'send', worker)).data;
  expect(receipt.delivery).toBe('queued');
  expect((await callTool(id, 'send', worker)).data).toEqual(receipt);
  sessions.setHidden(receipt.id, true);
  expect((await callTool(id, 'send', worker)).isError).toBe(true);
  sessions.setHidden(receipt.id, false);
  sessions.setHidden(id, true);
  expect((await callTool(id, 'send', worker)).isError).toBe(true);
  sessions.setHidden(id, false);
  node.harnesses = [];
  expect((await callTool(1, 'send', request)).isError).toBe(true);
  nodes[0] = { ...node, id: 'n2', harnesses: ['claude'] };
  expect((await callTool(1, 'send', request)).isError).toBe(true);
  expect(sessions.list()).toHaveLength(3);
});

test('скрытие Specialist во время создания блокирует первую отправку Worker', async () => {
  const { sessions, server, callTool, calls } = setup();
  servers.push(server);
  const { id } = (await callTool(1, 'send', creationRequest())).data;
  const create = sessions.create.bind(sessions);
  sessions.create = async settings => {
    const child = await create(settings);
    sessions.setHidden(id, true);
    return child;
  };
  const worker = creationRequest();
  expect((await callTool(id, 'send', worker)).isError).toBe(true);
  expect(calls).toHaveLength(1);
  expect(sessions.list()).toHaveLength(2);
  sessions.create = create;
  sessions.setHidden(id, false);
  expect((await callTool(id, 'send', worker)).isError).toBe(false);
  expect(calls).toHaveLength(2);
});

test('Node оставляет поручение steer за личным ходом и принимает уточнение в ходе поручения', async () => {
  const node = {id:'mac', name:'Mac', home:'/Users/test', platform:'darwin', harnesses:['claude'], online:true};
  const {server, sessions, calls, callTool} = setup(undefined, undefined, undefined, undefined, [node]);
  servers.push(server);
  const mac = await sessions.create({folder:node.home, nodeId:node.id, harness:'claude', model:'opus', reasoning:null});
  const send = async (message: string, clientMessageId: string) =>
    (await callTool(1, 'send', {id:mac.id, mode:'steer', message, clientMessageId})).data;
  const live: string[] = [];
  function start(index: number) {
    calls[index].start();
    calls[index].options.onSteer!(async (text, dispatch) => {
      dispatch();
      live.push(text);
      return 'accepted';
    });
  }
  mac.send('личное');
  start(0);
  const ping = crypto.randomUUID();
  const receipt = await send('ping', ping);
  await Bun.sleep(0);
  expect(live).toEqual([]);
  expect(receipt.delivery).toBe('queued');
  calls[0].answer('личный ответ');
  await Bun.sleep(0);
  start(1);
  expect(await send('ping', ping)).toMatchObject({queueId:receipt.queueId, delivery:'accepted'});
  const note = crypto.randomUUID();
  await send('уточнение', note);
  await Bun.sleep(0);
  expect((await send('уточнение', note)).delivery).toBe('accepted');
  expect(live).toEqual(['уточнение']);
  calls[1].answer('pong');
  await Bun.sleep(0);
  expect(calls).toHaveLength(3);
  expect(calls[2].text).toContain('] pong');
  calls[2].start();
  calls[2].answer('NO_REPLY');
  await Bun.sleep(0);
});

test('внутренний Dispatcher не превращает голосовую отправку в поручение Secretary', async () => {
  const { sessions, server, calls, callTool } = setup();
  servers.push(server);
  const voice = createDispatcher(sessions);
  const target = await sessions.create({folder:'/tmp', harness:'claude', model:'opus', reasoning:null});
  const args = {id:target.id, message:'вопрос', clientMessageId:crypto.randomUUID()};
  const receipt = await voice.execute('send', args);
  expect(receipt.queueId).toBeGreaterThan(0);
  calls[0].start();
  expect((await callTool(1, 'send', {...args, mode:'follow_up'})).isError).toBe(true);
  const note = {...args, message:'уточнение', mode:'steer', clientMessageId:crypto.randomUUID()};
  calls[0].options.onSteer!(async (_, dispatch) => {
    dispatch();
    return 'accepted';
  });
  const {queueId} = await voice.execute('send', note);
  await flush();
  expect(target.deliveryStatus(queueId)).toBe('accepted');
  calls[0].answer('ответ для звонка');
  await flush();
  expect(calls).toHaveLength(1);
  expect(sessions.get(1).queue.list()).toEqual([]);
});

for (const state of ['cancelled','uncertain']) test('повтор send с UUID подтверждает квитанцию сообщения, а не статус треда: '+state, async () => {
  const node = {id:'mac', name:'Mac', home:'/Users/test', platform:'darwin', harnesses:['codex'], online:true};
  const {server, sessions, calls, callTool, delivered} = setup(undefined, undefined, undefined, undefined, [node]);
  servers.push(server);
  const mac = await sessions.create({folder:node.home, nodeId:node.id, harness:'codex', model:'test', reasoning:null});
  const args = {id:mac.id, mode:'follow_up', clientMessageId:crypto.randomUUID(), message:'ping'};
  sessions.get(1).send('отправь');
  calls[0].start();
  node.online = state !== 'cancelled';
  const first = await callTool(1,'send',args);
  if (state === 'cancelled') mac.cancelQueued(first.data.queueId);
  else {
    calls[1].options.onDispatching();
    calls[1].end(false);
    await flush();
  }
  calls[0].answer('Проверяю');
  await flush();
  sessions.get(1).send('повтори');
  const retry = calls.at(-1)!;
  retry.start();
  expect((await callTool(1,'send',args)).data.delivery).toBe(state);
  retry.answer('NO_REPLY');
  await flush();
  const status = state === 'cancelled' ? 'отправка отменена' : 'доставка не подтверждена';
  expect(delivered.at(-1)?.text).toBe('Специалист #'+mac.id+' — '+status+'.');
  expect(calls.filter(c => c.text === 'ping')).toHaveLength(state === 'cancelled' ? 0 : 1);
});

test('HTTP MCP голосового хода выбирает только телефон звонка', async () => {
  await using p = await phone();
  const capabilities = async () => (await p.callTool(1, 'android_action', {action:'capabilities'})).data;
  p.android.register(() => {}, ['telegram']);
  expect((await capabilities()).installed).toEqual(['telegram']);
  const turn = p.say();
  turn.start();
  expect(await capabilities()).toMatchObject({available:false, installed:[]});
  p.android.register(p.socket, ['youtube']);
  expect(await capabilities()).toMatchObject({available:true, installed:['youtube']});
  turn.answer('ок');
  await flush();
});

test('preview_html keeps edits in one chat, rejects stale writes and never publishes HTML', async () => {
  const root = await mkdtemp(join(tmpdir(), 'html-'));
  try {
    const env = setup(root,'https://preview.example.com');
    servers.push(env.server);
    const other = (await env.callTool(1,'send',{name:'Проект',folder:root,message:'старт'})).data.id;
    const path = join(root,'one.html');
    await writeFile(path,'<p>private source</p>');
    const call = (action:string, props = {}, caller = 1) => env.callTool(caller,'preview_html',{action,...props});
    const {id} = (await call('create',{title:'One',path})).data;
    expect(id).toBeString();
    expect((await call('list',{},other)).data).toEqual([]);
    expect((await call('checkout',{id},other)).isError).toBe(true);
    expect((await call('update',{id,path,baseVersion:1},other)).isError).toBe(true);
    const copy = (await call('checkout',{id})).data;
    expect(await readFile(copy.path,'utf8')).toBe('<p>private source</p>');
    await writeFile(copy.path,'<p>new source</p>');
    expect((await call('update',{id,path:copy.path,baseVersion:1})).data.version).toBe(2);
    expect((await call('update',{id,path,baseVersion:1})).isError).toBe(true);
    const chat = env.sessions.chatHistory(1,10);
    expect(chat.filter((m:any)=>m.kind==='artifact').map((m:any)=>m.version)).toEqual([1,2]);
    expect(JSON.stringify(chat)).not.toContain('private source');
    expect(await readdir(root)).not.toContain('preview');
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('private HTML creation rolls back with a failed card and deletion removes versions and checkouts', async () => {
  const root = await mkdtemp(join(tmpdir(),'html-'));
  try {
    const {db,sessions,server} = setup(root);
    servers.push(server);
    const chat = await sessions.create({folder:root,harness:'claude',model:'opus',reasoning:null});
    const path = join(root,'source.html');
    await writeFile(path,'<h1>One</h1>');
    const create = () => chat.previewHtml(root,{action:'create',title:'One'},path);
    db.run("CREATE TRIGGER reject_card BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'no card'); END");
    expect(create).toThrow('no card');
    expect(db.query('SELECT id FROM html_versions').get()).toBeNull();
    db.run('DROP TRIGGER reject_card');
    const {id} = create() as {id:string};
    const copy = chat.previewHtml(root,{action:'checkout',id}) as {path:string};
    sessions.delete(chat.id);
    expect(db.query('SELECT id FROM html_versions').get()).toBeNull();
    expect(await Bun.file(copy.path).exists()).toBe(false);
    expect(await readFile(path,'utf8')).toBe('<h1>One</h1>');
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('note_save обновляет открытые заметки только после успешной записи в своей сессии', async () => {
  const p = setup();
  servers.push(p.server);
  const d = createDispatcher(p.sessions);
  const {id} = await d.execute('send', {name:'А', folder:'/tmp/a', message:'старт'});
  const own = await d.execute('note_save', {text:'личное'});
  expect((await p.callTool(id, 'note_save', {id:own.id, text:'замена'})).isError).toBe(true);
  expect((await p.callTool(id, 'note_save', {text:'проект'})).isError).toBe(false);
  expect(p.events.filter((e:any) => e.type === 'notesChanged')).toEqual([
    {type:'notesChanged', sessionId:1}, {type:'notesChanged', sessionId:id},
  ]);
});

test('html_render creates one private message in the invoking chat, ordinary Markdown remains text', async () => {
  const env = setup();
  servers.push(env.server);
  const title = 'Расчёт';
  const html = '<b>1</b><script>secretary.answer("test")</script>';
  const call = (html:string)=>env.callTool(1,'html_render',{title,html});
  expect((await call(' ')).isError).toBe(true);
  expect((await call('я'.repeat(32769))).isError).toBe(true);
  expect((await call(html)).isError).toBe(false);
  env.sessions.get(1).emit({type:'owner_reply',text:html});
  const history=env.sessions.chatHistory(1,10);
  expect(history.filter(m=>m.kind==='visual')).toHaveLength(1);
  expect(history.find(m=>m.kind==='visual')).toMatchObject({title,html});
  expect(history.at(-1)).toMatchObject({kind:'agent',text:html});
});

test('independentVoice не передаёт ответ в #1 и не принимает обычный steer в голосовой ход', async () => {
  const { sessions, server, calls, callTool } = setup();
  servers.push(server);
  const voice = createDispatcher(sessions);
  const {id} = await voice.execute('send', {name:'Тест', folder:'/tmp', message:'звонок', mode:'follow_up', clientMessageId:crypto.randomUUID()});
  const target = sessions.get(id);
  calls[0].start();
  const live: string[] = [];
  calls[0].options.onSteer!(async (text, dispatch) => {
    dispatch();
    live.push(text);
    return 'accepted';
  });
  await voice.execute('send', {id, message:'голосовое уточнение', mode:'steer'});
  await flush();
  const {data} = await callTool(1, 'send', {id, message:'поручение', mode:'steer'});
  await flush();
  expect(live).toEqual(['голосовое уточнение']);
  expect(target.deliveryStatus(data.queueId)).toBe('queued');
  calls[0].answer('ответ для звонка');
  await flush();
  expect(calls).toHaveLength(2);
  expect(calls[1].text).toEndWith('поручение');
  calls[1].start();
  calls[1].answer('итог поручения');
  await flush();
  expect(calls[2].text).toContain('] итог поручения');
  expect(target.info.parent_id).toBe(1);
});
for (const mode of ['follow_up', undefined]) test('#206: чужое сообщение в очереди не меняет квитанцию принятого UUID, mode='+mode, async () => {
  const { sessions, server, calls, callTool, delivered } = setup();
  servers.push(server);
  const target = await sessions.create({folder:'/tmp', harness:'claude', model:'opus', reasoning:null});
  const args = { id:target.id, message:'первое', mode, clientMessageId:crypto.randomUUID() };
  const first = await callTool(1, 'send', args);
  calls[0].start();
  target.send('второе');
  sessions.get(1).send('повтори');
  calls[1].start();
  const replay = await callTool(1, 'send', args);
  expect(replay.data.queueId).toBe(first.data.queueId);
  expect((await callTool(1, 'read', {id:target.id, queueId:first.data.queueId})).data.delivery).toBe('accepted');
  calls[1].answer('NO_REPLY');
  await flush();
  expect(delivered.map(m => m.text)).toEqual(['Сейчас разберусь.']);
  expect(target.queue.list().map(m => m.text)).toEqual(['второе']);
});

test('личные дела доступны CLI принятого хода #1, без MCP и доступа Specialist',async()=>{
  const {todoAccess}=await import('./todos');
  const {db,sessions,server,calls,rpc} = setup();
  servers.push(server);
  const todo=todoAccess(db,()=>{});
  const local=serveMcp(sessions,{port:0,todo});
  servers.push(local);
  const request=async(key:string)=> (await fetch(local.url+'todo',{method:'POST',
    headers:{authorization:'Bearer '+key},body:JSON.stringify({action:'list'})})).status;
  const child=await sessions.create({folder:'/tmp/project',parentId:1,harness:'claude',model:'opus',reasoning:null});
  const send=(id:number)=>sessions.get(id).send('Личные дела', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  send(1);
  const key=calls[0].options.todoKey!;
  expect(key).toBeTruthy();
  expect(await request(key)).toBe(403);
  calls[0].start();
  expect(await request(key)).toBe(200);
  send(child.id);
  calls[1].start();
  expect(calls[1].options.todoKey).toBeUndefined();
  expect(await request(child.context.mcpToken!)).toBe(403);
  const {spawnHarness} = await import('./harness');
  for (const [i,expected] of [[0,0],[1,1]]) {
    const proc = spawnHarness(['bash','./secretary','todo','list'],join(import.meta.dir,'..'),calls[i].options,
      {...process.env,USER_TODO_ACCESS:key,SECRETARY_MCP_PORT:String(local.port)});
    expect(await proc.child.exited).toBe(expected);
    if (!expected) expect(await new Response(proc.child.stdout).json()).toEqual({items:[]});
    await proc.close();
  }
  for (const id of [1,child.id]) expect((await rpc(id,'tools/list')).body.result.tools.some((t:any)=>t.name.includes('todo'))).toBe(false);
  calls[0].answer('Ответ');
  await flush();
  expect(await request(key)).toBe(403);
  const old=todo.grant();
  expect(await request(old.key)).toBe(200);
  todo.grant();
  expect(await request(old.key)).toBe(403);
  calls[1].answer('NO_REPLY');
  await flush();
});

test('#206: старая квитанция без номера сообщения не наследует состояние треда', async () => {
  const { sessions, db, server, calls, callTool, delivered } = setup();
  servers.push(server);
  const target = await sessions.create({folder:'/tmp', harness:'claude', model:'opus', reasoning:null});
  const args = { id:target.id, message:'первое', clientMessageId:crypto.randomUUID() };
  await callTool(1, 'send', args);
  calls[0].start();
  db.query('UPDATE message_receipts SET pending_id = NULL WHERE id = ?').run(args.clientMessageId);
  sessions.get(1).send('повтори');
  calls[1].start();
  const replay = await callTool(1, 'send', args);
  expect(replay.data.queueId).toBeNull();
  calls[1].answer('NO_REPLY');
  await flush();
  expect(delivered.map(m => m.text)).toEqual(['Сейчас разберусь.', 'Специалист #'+target.id+' — доставка не подтверждена.']);
  expect(calls).toHaveLength(2);
});

for (const create of [true,false]) for (const voiceFirst of [true,false]) {
  test('квитанция UUID привязана к маршруту отчёта, создание='+create+', голос первым='+voiceFirst, async () => {
    const { sessions, server, calls, callTool } = setup();
    servers.push(server);
    const voice = createDispatcher(sessions);
    const target = create ? {name:'Тест',folder:'/tmp',mode:'follow_up'} :
      {id:(await sessions.create({folder:'/tmp',harness:'claude',model:'opus',reasoning:null,parentId:1})).id};
    const args = {...target, message:'проверка', clientMessageId:crypto.randomUUID()};
    const send = async (internal:boolean) => {
      if (internal) return voice.execute('send', args);
      const result = await callTool(1,'send',args);
      if (result.isError) throw new Error(result.data);
      return result.data;
    };
    const first = await send(voiceFirst);
    expect(first.queueId).toBeGreaterThan(0);
    await expect(send(!voiceFirst)).rejects.toThrow('уже использован');
    expect((await send(voiceFirst)).queueId).toBe(first.queueId);
    expect(calls).toHaveLength(1);
  });
}

for (const mode of [false, true]) test('одна реплика до send, повтор UUID, два адресата и итог, reply_to_user='+mode, async () => {
  const {db,sessions,server,calls,callTool,delivered} = setup();
  servers.push(server);
  sessions.setExperimentalMode(mode);
  const main = sessions.get(1);
  const begin = (text:string) => callTool(1,'begin_delegation',{text});
  expect((await begin('Checking.')).isError).toBe(true);
  main.send('Check two projects');
  calls[0].start();
  expect((await begin('NO_REPLY')).isError).toBe(true);
  expect((await begin('Checking.')).data).toEqual({delivered:true});
  await begin('Again.');
  expect(delivered.map(m=>m.text)).toEqual(mode ? [] : ['Checking.']);
  expect(calls).toHaveLength(1);
  const args = {name:'One',folder:'/tmp',message:'do it',mode:'follow_up',clientMessageId:crypto.randomUUID()};
  const first = await callTool(1,'send',args);
  expect(first.isError).toBe(false);
  expect((await callTool(1,'send',args)).data.id).toBe(first.data.id);
  expect((await callTool(1,'send',{...args,name:'Two',clientMessageId:crypto.randomUUID()})).isError).toBe(false);
  expect(calls).toHaveLength(3);
  const final = 'Checked both. One needs approval.';
  if (mode) await callTool(1,'reply_to_user',{text:final});
  calls[0].answer(mode?'NO_REPLY':final);
  await Bun.sleep(0);
  expect(chatPage(db,1).messages.filter(m=>m.kind==='agent').map(m=>m.text)).toEqual(['Checking.',final]);
  expect(db.query("select count(*) from events where json_extract(json,'$.type')='delegation_status'").values()).toEqual([[3]]);
});

for (const mode of [false,true]) test('скрытое «Передал» не скрывает отказ, повтор UUID заменяет старую ошибку, режим '+mode, async () => {
  const {sessions,server,calls,callTool,delivered} = setup();
  servers.push(server);
  sessions.setExperimentalMode(mode);
  const main = sessions.get(1);
  main.send('проверь');
  calls[0].start();
  const args = {id:2,message:'проверка',mode:'follow_up',clientMessageId:crypto.randomUUID()};
  expect((await callTool(1,'send',args)).isError).toBe(true);
  if (mode) await callTool(1,'reply_to_user',{text:'Передал'});
  calls[0].answer('Уже передал');
  await Bun.sleep(0);
  expect(delivered.at(-1)?.text).toBe(mode ? undefined : 'Специалист #2 — ошибка отправки.');
  main.send('повтори');
  calls[1].start();
  expect((await callTool(1,'send',args)).isError).toBe(true);
  const target = await sessions.create({folder:'/tmp',name:'Проект',harness:'claude',model:'opus',reasoning:null});
  expect(target.id).toBe(args.id);
  expect((await callTool(1,'send',args)).isError).toBe(false);
  calls[1].answer('NO_REPLY');
  await Bun.sleep(0);
  expect(delivered.map(m=>m.text)).toEqual(mode ? [] : ['Сейчас разберусь.','Специалист #2 — ошибка отправки.','Сейчас разберусь.']);
});

test('просьба через steer во время отчёта разрешает начальную реплику только после принятия', async () => {
  const {sessions,server,calls,callTool,delivered} = setup();
  servers.push(server);
  const main = sessions.get(1);
  main.enqueueReport('[report #2 claude /tmp] готово');
  calls[0].start();
  const begin = () => callTool(1,'begin_delegation',{text:'Проверю.'});
  expect((await begin()).isError).toBe(true);
  main.send('проверь', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  expect((await begin()).isError).toBe(true);
  calls[0].options.onSteer!(async (_, dispatch) => { dispatch(); return 'accepted'; });
  await Bun.sleep(0);
  expect((await begin()).isError).toBe(false);
  expect(delivered.map(m=>m.text)).toEqual(['Проверю.']);
});


for (const mode of [false,true]) test('координация: свободный родитель, уточнение занятому Worker и возврат по отчёту, reply_to_user=' + mode, async () => {
  const {sessions,server,calls,callTool,delivered} = setup();
  servers.push(server);
  sessions.setExperimentalMode(mode);
  const main = sessions.get(1);
  main.send('Проверь шапку');
  calls[0].start();
  await callTool(1,'begin_delegation',{text:'Проверю шапку.'});
  const specialist = (await callTool(1,'send',{name:'UI',folder:'/tmp/ui',message:'Проверь шапку',mode:'follow_up',clientMessageId:crypto.randomUUID()})).data.id;
  calls[1].start();
  const worker = (await callTool(specialist,'send',{name:'Телефон',message:'Проверь WebView',mode:'follow_up',clientMessageId:crypto.randomUUID()})).data.id;
  calls[2].start();
  const received:string[] = [];
  calls[2].options.onSteer!(async (text,dispatch)=>{dispatch();received.push(text);return 'accepted'});
  calls[0].answer('NO_REPLY');
  calls[1].answer('NO_REPLY');
  await flush();
  expect(main.info.status).toBe('idle');
  expect(sessions.get(specialist).info.status).toBe('idle');
  expect(calls).toHaveLength(3);
  expect(delivered.map(m=>m.text)).toEqual(mode ? [] : ["Проверю шапку."]);

  main.send('Только яркость');
  calls[3].start();
  await callTool(1,'send',{id:specialist,message:'Только яркость',mode:'steer',clientMessageId:crypto.randomUUID()});
  calls[4].start();
  const correction = {id:worker,message:'Только яркость',mode:'steer',clientMessageId:crypto.randomUUID()};
  await callTool(specialist,'send',correction);
  await callTool(specialist,'send',correction);
  await flush();
  expect(received).toEqual(['Только яркость']);
  expect(calls[2].options.interrupt.aborted).toBe(false);
  calls[3].answer('NO_REPLY');
  calls[4].answer('NO_REPLY');
  await flush();
  calls[2].answer('Блокер: нет устройства');
  await flush();
  expect(calls[5].text).toContain('[report #'+worker+' ');
  expect(calls[5].text).toContain('нет устройства');
  calls[5].start();
  calls[5].answer('Проверил в браузере. Нужен доступ к телефону.');
  await flush();
  expect(calls[6].text).toContain('[report #'+specialist+' ');
  expect(calls[6].text).toContain('Нужен доступ');
  calls[6].start();
  calls[6].answer('NO_REPLY');
  await flush();
  expect(calls).toHaveLength(7);
});

test('Worker Groups: две фичи, уточнение, независимое ревью и остановка одной группы', async () => {
  const { sessions, server, calls, rpc, callTool, db } = setup(undefined,undefined,undefined,undefined,
    [{id:'private', name:'Другая машина', online:true, harnesses:['claude']}]);
  servers.push(server);
  const specialist = (await sessions.create({folder:'/tmp', harness:'claude', model:'opus', reasoning:null})).id;
  const task = (name:string, message:string) => ({name, message, mode:'follow_up', clientMessageId:crypto.randomUUID()});
  const send = async (id:number, args:Record<string,unknown>) => {
    const result = await callTool(id, 'send', args);
    expect(result.isError).toBe(false);
    return result.data;
  };
  const request = {...task('Шапка','Только яркость'), group:true};
  const a = (await send(specialist, request)).id;
  expect(calls[0].options.systemPrompt).toContain('ответственный за одну фичу');
  expect(calls[0].options.systemPrompt).toContain('Никогда не отправляй владельцу CSV');
  calls[0].start();
  const b = (await send(specialist, {...task('Очередь','Без дублей'), group:true})).id;
  calls[1].start();
  expect((await send(specialist, request)).id).toBe(a);
  expect(calls).toHaveLength(2);
  expect(calls[0].options.mcpRole).toBe('worker');
  expect((await rpc(a,'tools/list')).body.result.tools.map((t:any)=>t.name).sort()).toEqual(['change_model','list','read','recall','send','stop']);
  expect((await callTool(a,'send',{...task('Ещё','Нет'),group:true})).isError).toBe(true);
  expect((await callTool(a,'send',{name:'Без UUID',message:'Нет'})).isError).toBe(true);
  const review = task('Ревью','Проверь шапку');
  const child = (await send(a,review)).id;
  calls[2].start();
  expect((await send(a,review)).id).toBe(child);
  expect((await rpc(child,'tools/list')).body.result.tools.map((t:any)=>t.name)).toEqual(['recall']);
  expect((await callTool(a,'read',{id:child,raw:true})).isError).toBe(true);
  for (const id of [a,child])
    expect((await callTool(id,'knowledge_publish')).data).toContain('Неизвестный инструмент');
  expect((await callTool(a,'note_list')).isError).toBe(true);
  const other = (await send(b,task('Тесты','Проверь очередь'))).id;
  calls[3].start();
  for (const name of ['read','stop','send']) {
    expect((await callTool(a,name,{id:other,...task('Нет','Нет')})).isError).toBe(true);
  }
  expect((await callTool(a,'list')).data.nodes).toBeUndefined();
  expect((await callTool(a,'list')).data.sessions.map((s:any)=>s.id)).toEqual([child]);
  const seen:string[] = [];
  for (const i of [0,2]) calls[i].options.onSteer!(async (text,dispatch)=>{dispatch();seen.push(text);return 'accepted'});
  for (const [from,id] of [[specialist,a],[a,child]]) {
    const correction = {id, mode:'steer', message:'Без изменения размера', clientMessageId:crypto.randomUUID()};
    await send(from,correction);
    await send(from,correction);
    await flush();
  }
  expect(seen).toEqual(['Без изменения размера','Без изменения размера']);
  const queued = await send(b,{id:other, message:'Проверить ещё раз', mode:'follow_up', clientMessageId:crypto.randomUUID()});
  sessions.schedules.add(other,'продолжение',undefined,new Date(Date.now()+60000).toISOString());
  expect((await callTool(specialist,'stop',{id:b})).isError).toBe(false);
  expect(calls[1].options.stop.aborted).toBe(true);
  expect(calls[3].options.stop.aborted).toBe(true);
  expect(sessions.get(other).deliveryStatus(queued.queueId)).toBe('cancelled');
  expect(db.query('SELECT 1 FROM schedules WHERE session_id=? AND next_run IS NOT NULL').get(other)).toBeNull();
  expect((await rpc(b,'tools/list')).status).toBe(401);
  calls[1].end(false);
  calls[3].end(false);
  calls[0].answer('NO_REPLY');
  await flush();
  expect(calls).toHaveLength(4);
  calls[2].answer('Ревью: размер 6×6');
  await flush();
  expect(calls[4].text).toContain('[report #'+child+' ');
  calls[4].start();
  calls[4].answer('Проверено 6×6, изменение яркости');
  await flush();
  expect(calls[5].text).toContain('[report #'+a+' ');
  expect(calls[5].text).toContain('Проверено 6×6');
  calls[5].start();
  calls[5].answer('NO_REPLY');
  await flush();
  expect(calls).toHaveLength(6);
});

test('Worker Groups: stop Specialist во время проверки модели отменяет создание', async () => {
  const {sessions,server,calls,callTool} = setup();
  servers.push(server);
  const specialist = await sessions.create({folder:'/tmp', harness:'claude', model:'opus', reasoning:null});
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  sessions.check = async () => { started.resolve(); await release.promise; };
  const creation = callTool(specialist.id,'send',{group:true, name:'Фича', message:'Начни', mode:'follow_up', clientMessageId:crypto.randomUUID()});
  await started.promise;
  sessions.stop(specialist.id);
  release.resolve();
  expect((await creation).isError).toBe(true);
  expect(sessions.children(specialist.id)).toHaveLength(0);
  expect(calls).toHaveLength(0);
});

test('Worker Groups: рестарт сохраняет состав, требования, уточнения и UUID каждого уровня', async () => {
  const root = await mkdtemp(join(tmpdir(),'feature-group-'));
  const open = () => setup(root,undefined,undefined,undefined,[],undefined,join(root,'state.db'));
  const group = {name:'А',message:'Исходное требование',group:true,mode:'follow_up',clientMessageId:crypto.randomUUID()};
  const review = {name:'Проверка',message:'Проверь',mode:'follow_up',clientMessageId:crypto.randomUUID()};
  let env = open();
  try {
    const specialist = (await env.sessions.create({folder:root,harness:'claude',model:'opus',reasoning:null})).id;
    const lead = (await env.callTool(specialist,'send',group)).data;
    env.calls[0].start();
    const child = (await env.callTool(lead.id,'send',review)).data;
    env.calls[1].start();
    env.calls[0].answer('NO_REPLY');
    await flush();
    env.server.stop(true);
    env.db.close();
    env = open();
    expect((await env.callTool(specialist,'send',group)).data).toMatchObject({id:lead.id,queueId:lead.queueId});
    expect(env.calls).toHaveLength(0);
    const correction = {id:lead.id,message:'Уточнение',mode:'steer',clientMessageId:crypto.randomUUID()};
    await env.callTool(specialist,'send',correction);
    env.calls[0].start();
    expect((await env.callTool(lead.id,'send',review)).data).toMatchObject({id:child.id,queueId:child.queueId});
    const result = await env.callTool(lead.id,'list');
    expect(result.data.requirements.map((r:any)=>r.text)).toEqual([group.message,correction.message]);
    expect(env.calls).toHaveLength(1);
    expect(env.sessions.children(lead.id)).toHaveLength(1);
  } finally {
    env.server.stop(true);
    env.db.close();
    await rm(root,{recursive:true,force:true});
  }
});
import {Realtime} from './realtime';
import {conversation} from './call-conversation';

test('Voice Call → Secretary → MCP send → отчёт → тот же звонок',async()=>{
  const {db,sessions,calls,callTool,rpc}=setup();
  const child=await sessions.create({harness:'claude',model:'m',reasoning:null,folder:'/tmp',name:'test'});
  const voice=new VoiceCalls(db,()=>{}), output:any[]=[],spoken:string[]=[];
  const owner=(e:any)=>output.push(e);
  const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID()};
  voice.start(cmd,owner);
  const link=conversation(voice,sessions,cmd,owner,async text=>{spoken.push(text);return Buffer.alloc(4800);});
  const input=crypto.randomUUID(),phrase=crypto.randomUUID();
  link.submit(phrase,input);link.submit(phrase,input);
  expect(calls.length).toBe(1);
  const initial=calls[0].options.systemPrompt!;
  expect(initial).toContain('list и send');
  expect(initial).toContain('follow_up');
  expect(initial).not.toMatch(/call_task|\bread\b|steer|report_issue|skill_propose/);
  const names=async()=> (await rpc(1,'tools/list')).body.result.tools.map((t:any)=>t.name);
  expect(await names()).toEqual(['list','send']);
  expect((await callTool(1,'list')).isError).toBe(true);
  expect((await callTool(1,'send',{id:child.id,mode:'follow_up',clientMessageId:crypto.randomUUID(),message:phrase})).isError).toBe(true);
  expect(calls.length).toBe(1);
  calls[0].start();
  expect(await names()).toEqual(['list','send']);
  expect((await callTool(1,'read',{id:1,raw:true})).isError).toBe(true);
  const args={id:child.id,mode:'follow_up',clientMessageId:crypto.randomUUID(),message:phrase};
  expect((await callTool(1,'send',args)).isError).toBe(false);
  await callTool(1,'send',args);
  expect(calls.length).toBe(2);
  calls[1].start();
  calls[0].answer('NO_REPLY');
  await flush();
  const evidence=crypto.randomUUID();
  calls[1].answer(evidence);
  await flush();
  expect(calls[2].text).toContain(evidence);
  expect(calls[2].options.systemPrompt).toContain('Не запускай поручение заново');
  expect(calls[2].options.systemPrompt).not.toContain('NO_REPLY');
  expect(spoken).toEqual([]);
  calls[2].start();
  const final=crypto.randomUUID();
  calls[2].answer(final);
  await flush();
  expect(spoken).toEqual([final]);
  expect(output.filter(e=>e.kind==='secretaryAudio').map(e=>e.callId)).toEqual([cmd.callId]);
  link.submit(crypto.randomUUID());
  calls[3].start();
  voice.close(owner);
  calls[3].answer(crypto.randomUUID());
  await flush();
  expect(spoken).toEqual([final]);
});

for(const route of ['Chat','Cascade','PAG',...(process.env.SECRETARY_TEST_LOCAL_AUDIO==='1'?['Local']:[])]) test('Voice ingress '+route+' → Secretary',async()=>{
  const offline=route==='Local';
  const {db,sessions,calls}=setup();
  const voice=new VoiceCalls(db,()=>{}),output:any[]=[],spoken:string[]=[];
  const owner=(e:any)=>output.push(e);
  const phrase='Какая у меня завтра тренировка?';
  let transcript=phrase;
  const prompts:any[]=[], audio:any[]=[];
  const pipeline={mode:'cascade' as const,asr:'mic',tts:'out',llm:route==='PAG'?'voice-pag/sample':'llm'};
  const model=offline?'secretary-local':route==='Chat'?'secretary-chat/gpt-realtime':pipeline;
  const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),model,voice:offline || route==='Chat'?'default':'marin'};
  voice.start(cmd,owner);
  const sent:any[]=[];
  const ws:any={readyState:1,bufferedAmount:0,close(){},send(s:string){sent.push(JSON.parse(s));}};
  const cloud:any={catalog:()=>({llm:[{id:pipeline.llm}],asr:[{id:'mic'}],tts:[{id:'out',voices:['marin']}]}),
    openAsr:(id:string)=>{expect(id).toBe('mic');return {ready:Promise.resolve(),audio(){},stop(){},finish:async()=>transcript};},
    async generateCloud(id:string,messages:any[],_:AbortSignal,delta:(text:string)=>void){
      prompts.push({id,messages});
      delta('Ответ модели');
      return 'answer';
    },
    async speakCloud(tts:string,voice:string,text:string,_:AbortSignal,emit:(data:string)=>void){
      audio.push({tts,voice,text});emit('AAA=');
    }};
  const rt=new Realtime(voice,()=>{},{SECRETARY_REALTIME_MODEL:'gpt-realtime',SECRETARY_REALTIME_ENDPOINT:'wss://gateway.invalid/v1/realtime',SECRETARY_REALTIME_KEY:'test'},
    ()=>ws,{list:()=>[]} as any,new (await import('./live-chat')).LiveChat(sessions,db),cloud,undefined,undefined,async text=>{spoken.push(text);return Buffer.alloc(2400);},sessions);
  try{
    const receive=(type:string,extra={})=>ws.onmessage({data:JSON.stringify({type,...extra})});
    const ready=rt.start(cmd,owner);
    if(route==='Chat'){
      ws.onopen();
      expect(sent[0].session.instructions).toContain('Распознай');
      expect(sent[0].session.instructions).not.toContain('delegate');
      expect(sent[0].session.tools).toBeUndefined();
      receive('session.updated');
    }
    await ready;
    const stream=rt.stream(cmd,owner),id=crypto.randomUUID();
    async function ordinary(){
      const turn=crypto.randomUUID();
      transcript='Секретарь, почему небо голубое?';
      stream.audio('AAA=',turn);stream.commit(turn);stream.commit(turn);
      await flush();
      expect(output.some(e=>e.kind==='audio' && e.turnId===turn)).toBe(true);
      stream.played(turn);
      transcript=phrase;
    }
    if(typeof model==='object'){
      await ordinary();
      expect(calls).toHaveLength(0);
    }
    const pcm=offline?await (await import('./speech')).piperReport(phrase,AbortSignal.timeout(8000)):Buffer.alloc(9600);
    for(let i=0;i<pcm.length;i+=4800)stream.audio(pcm.subarray(i,i+4800).toString('base64'),id);
    stream.commit(id);stream.commit(id);
    if(route==='Chat'){
      receive('input_audio_buffer.committed',{item_id:id});
      for(let i=0;i<2;i++)receive('conversation.item.input_audio_transcription.completed',{item_id:id,transcript:phrase});
    }
    const approve=async(action:string)=>{
      await flush();
      const offer=output.findLast(e=>e.kind==='proposal');
      expect(offer.action).toBe(action);
      const cmd={action,token:offer.token,task:0,text:''};
      await stream.decision(cmd);
      await expect(stream.decision(cmd)).rejects.toThrow();
    };
    if(typeof model==='object') {
      expect(calls).toHaveLength(0);
      await approve('handoff');
    }
    const limit=Date.now()+8000;
    while(!calls.length && Date.now()<limit) await Bun.sleep(20);
    expect(calls.length).toBe(1);
    expect(calls[0].text).toContain(phrase.slice(0,-1));
    calls[0].start();
    const answer="Тренировка в семь.";
    calls[0].answer(answer);
    await flush();
    if(typeof model==='object') {
      expect(spoken).toEqual([]);
      expect(audio).toHaveLength(1);
      await approve('speak');
      expect(audio.pop()).toEqual({tts:'out',voice:'marin',text:answer});
      stream.played(output.findLast(e=>e.kind==='answer').turnId);
    } else {
      expect(spoken).toEqual([answer]);
      expect(output.some(e=>e.kind==='secretaryAudio')).toBe(true);
    }
    expect(JSON.stringify(sent)).not.toContain(answer);
    expect(sent.some(e=>e.type==='response.create')).toBe(false);
    if(typeof model==='object'){
      expect(audio).toHaveLength(1);
      expect(output.some(e=>e.kind==='audio' && e.turnId===id)).toBe(false);
      await ordinary();
      expect(calls).toHaveLength(1);
      expect(prompts[0].messages[0].content).toContain('вызови delegate');
      expect(prompts[1].messages[0].content).toContain('независимый общий вопрос');
      expect(prompts[1].messages.map((m:any)=>m.role)).toEqual(['system','user']);
      expect(prompts.map(p=>p.id)).toEqual(Array(2).fill(pipeline.llm));
      expect(JSON.stringify(prompts)).not.toContain(phrase);
      expect(JSON.stringify(prompts)).not.toContain(answer);
      expect(audio).toEqual(Array(2).fill({tts:'out',voice:'marin',text:'Ответ модели'}));
      calls[0].end(true);
      await flush();
      for(const line of ['Напомни, когда в следующий раз вернусь домой','Купить хлеб']){
        transcript=line;
        const turn=crypto.randomUUID();
        stream.audio('AAA=',turn);stream.commit(turn);stream.commit(turn);
        await approve('handoff');
        await approve('speak');
        stream.played(output.findLast(e=>e.kind==='answer').turnId);
        await flush();
      }
      expect(db.query('SELECT text FROM geo_rules').all()).toEqual([{text:'Купить хлеб'}]);
      expect(audio.slice(2).map(a=>a.text)).toMatchObject([expect.stringContaining('Что напомнить'),expect.stringContaining('Купить хлеб')]);
      expect(prompts).toHaveLength(2);
      expect(audio).toHaveLength(4);
    }
    if(route==='Chat') {
      const turn=crypto.randomUUID();
      transcript='Сразу обновляй, запомни это';
      stream.audio(Buffer.alloc(9600).toString('base64'),turn);
      stream.commit(turn);stream.commit(turn);
      if(route==='Chat'){
        receive('input_audio_buffer.committed',{item_id:turn});
        receive('conversation.item.input_audio_transcription.completed',{item_id:turn,transcript});
      }
      await flush();
      const cards=output.filter(m=>m.type==='ownerMemory');
      expect(cards).toHaveLength(1);
      expect(cards[0].value).toBe('Сразу обновляй');
      expect(JSON.stringify(prompts)).not.toContain('обновляй');
      expect(sessions.facts.ownerFacts().facts).toHaveLength(0);
      expect(spoken.at(-1)).toContain('подтверждения');
      sessions.facts.ownerMemory.decide(owner,cards[0].token,true,new (await import('./memory')).Memory('/nonexistent'));
      await flush();
      expect(spoken.at(-1)).toBe('Запомнил.');
      const open=crypto.randomUUID();
      transcript='Открой заметки';
      stream.audio(Buffer.alloc(9600).toString('base64'),open);
      stream.commit(open);stream.commit(open);
      if(route==='Chat'){
        receive('input_audio_buffer.committed',{item_id:open});
        receive('conversation.item.input_audio_transcription.completed',{item_id:open,transcript});
      }
      await flush();
      expect(output.filter(m=>m.type==='ownerShortcut')).toMatchObject([{destination:'notes'}]);
      expect(spoken.at(-1)).toContain('Открыть заметки');
      expect(JSON.stringify(prompts)).not.toContain('Открой заметки');
      expect(sessions.facts.ownerFacts().facts).toHaveLength(1);
    }
  }finally{rt.close(owner);voice.close(owner);}
});

import {LiveTurns} from './live-turns';
test('Live: позднее ASR не попадает в следующую реплику',async()=>{
  const sockets:any[]=[],sent:any[]=[];
  let submitted=Promise.withResolvers<void>();
  const live=new LiveTurns(()=>{},'call','stream',new Set(),'gpt-live-1',()=>{
    const ws:any={readyState:1,bufferedAmount:0,send(data:string){ws.first ??= JSON.parse(data);},close(){}};
    sockets.push(ws);
    return ws;
  },(text,id)=>{sent.push([text,id]);submitted.resolve();},()=>{});
  const receive=(socket:any,type:string,delta='')=>socket.onmessage({data:JSON.stringify({type,delta})});
  const ids=[crypto.randomUUID(),crypto.randomUUID()];
  try{
    for(const id of ids){
      live.audio(Buffer.alloc(4800).toString('base64'),id);
      live.commit(id);live.commit(id);
    }
    expect(sockets.length).toBe(1);
    for(const [i,id] of ids.entries()){
      const socket=sockets[i];
      socket.onopen();
      expect(socket.first.session.instructions).toContain('Распознай');
      expect(socket.first.session.instructions).not.toContain('делегируй');
      receive(socket,'session.started');
      if(i)receive(sockets[0],'session.input_transcript.delta','лишнее');
      receive(socket,'session.input_transcript.delta',id);
      await submitted.promise;
      submitted=Promise.withResolvers<void>();
      expect(sent[i]).toEqual([id,id]);
    }
    expect(sent.length).toBe(2);
  }finally{live.close();}
},10000);

test('Возвращение домой из звонка: локальный ответ, один черновик, автономное уведомление и повтор синхронизации',async()=>{
  const {db,sessions,calls}=setup();
  const {geoResponse}=await import('./geo');
  const voice=new VoiceCalls(db,()=>{}), spoken:string[]=[];
  const owner=()=>{};
  const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID()};
  voice.start(cmd,owner);
  const link=conversation(voice,sessions,cmd,owner,async text=>{spoken.push(text);return Buffer.alloc(2400);});
  try {
    const turn=crypto.randomUUID();
    for(let i=0;i<2;i++)link.submit('Когда приду домой, напомни купить хлеб',turn);
    await flush();
    expect(calls).toHaveLength(0);
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).toContain('хлеб');
    const deviceId=crypto.randomUUID();
    async function sync(events:object[]){
      const response=await geoResponse(db,'test','device',new Request('https://host.invalid/api/geo',{
        method:'POST',headers:{'X-Secretary-Host':'test'},body:JSON.stringify({op:'sync',version:1,name:'Test',deviceId,events})
      }));
      expect(response.status).toBe(200);
      return (await response.json()).reminders;
    }
    const rules=await sync([]);
    expect(rules).toHaveLength(1);
    const {id,rev}=rules[0];
    const events=['registered','wait_exit','armed','fired','posted'].map((kind,i)=>({kind,id,rev,placeVersion:1,eventId:crypto.randomUUID(),seq:i+1}));
    for(let i=0;i<2;i++)expect(await sync(events)).toMatchObject([{id,observed:'posted',desired:'complete'}]);
    expect(db.query('SELECT count(*) n FROM geo_receipts').get()).toEqual({n:5});
  }finally{link.close();voice.close(owner);}
});

test('#234 подтверждённая диктовка в основной чат создаёт одно напоминание без модели',async()=>{
  const {db,sessions,calls}=setup();
  const {LiveChat}=await import('./live-chat');
  const chat=new LiveChat(sessions,db);
  const key=crypto.randomUUID();
  for(let i=0;i<2;i++)expect(chat.send('Когда приду домой, напомни купить хлеб',key,1)).toContain('сохранён в чате');
  await flush();
  expect(calls).toHaveLength(0);
  expect(db.query('SELECT text FROM geo_rules').all()).toEqual([{text:'Купить хлеб'}]);
});
test('параллельные list возвращают сессии и готовые модели, пока один каталог недоступен', async () => {
  const catalog = Promise.withResolvers<never[]>();
  const { server, sessions, callTool } = setup(undefined, undefined, undefined, undefined, [], undefined, ':memory:', async harness =>
    harness === 'codex' ? catalog.promise : [{ id: harness, supportedReasoningEfforts: [] }]);
  servers.push(server);
  const target = await sessions.create({folder:'/tmp', harness:'claude', model:'opus', reasoning:null});
  try {
    const results = await Promise.all(Array.from({length:8}, () => callTool(1,'list')));
    for (const {data} of results) {
      expect(data.sessions.map((s:any) => s.id)).toEqual([target.id]);
      expect(data.models.claude).toEqual([{id:'claude', reasoning:[]}]);
      expect(data.models.codex).toBeUndefined();
    }
  } finally {
    catalog.resolve([]);
  }
  expect((await callTool(1,'list')).data.models.codex).toEqual([]);
});

test('Secretary передаёт продолжение в активный ход, независимые поручения ждут', async () => {
  const {server,calls,callTool,rpc} = setup();
  servers.push(server);
  const tools = (await rpc(1,'tools/list')).body.result.tools;
  const send = tools.find((tool:any) => tool.name === 'send');
  expect(send.description).toContain('steer');
  expect(send.description).toContain('follow_up');
  const {id} = (await callTool(1,'send',creationRequest())).data;
  calls[0].start();
  const live:string[] = [];
  calls[0].options.onSteer!(async (text, dispatch) => {
    dispatch();
    live.push(text);
    return 'accepted';
  });
  const args = {id, message:'уточнение', clientMessageId:crypto.randomUUID()};
  const first = await callTool(1,'send',args);
  await flush();
  expect(live).toEqual(['уточнение']);
  expect((await callTool(1,'send',args)).data.queueId).toBe(first.data.queueId);
  expect((await callTool(1,'send',{id,message:'отдельно',mode:'follow_up'})).data.delivery).toBe('queued');
  expect((await callTool(1,'send',{id,message:'после',immediate:false})).data.status).toBe('queued');
  await flush();
  expect(live).toEqual(['уточнение']);
  expect(calls[0].options.interrupt.aborted).toBe(false);
});

test('read, raw и recall поручения не раскрывают личные реплики Specialist',async()=>{
  const {sessions,calls,callTool,server}=setup();
  servers.push(server);
  const s=await sessions.create({folder:'/tmp',parentId:1,harness:'claude',model:'test',reasoning:null});
  s.emit({type:'user',message:{role:'user',content:'PRIVATELEGACY'}});
  s.send('PRIVATEINPUT', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  s.showFiles([], 'PRIVATEFILE');
  calls[0].answer('PRIVATEANSWER');
  await flush();
  sessions.sendToSpecialist(s.id,'TASKMARKER',{delegated:true});
  calls[1].start();
  for(const raw of [false,true]) {
    const read=await callTool(1,'read',{id:s.id,raw,limit:30});
    expect(JSON.stringify(read.data)).toContain('TASKMARKER');
    expect(JSON.stringify(read.data)).not.toContain('PRIVATE');
  }
  expect((await callTool(s.id,'recall',{query:'PRIVATELEGACY'})).data).toEqual([]);
  expect((await callTool(s.id,'recall',{query:'PRIVATEINPUT'})).data).toEqual([]);
  expect((await callTool(s.id,'recall',{query:'PRIVATEANSWER'})).data).toEqual([]);
  expect(JSON.stringify((await callTool(s.id,'recall',{query:'TASKMARKER'})).data)).toContain('TASKMARKER');
});

test('preview_html скрывает личный документ в поручении той же Session',async()=>{
  const root=await mkdtemp(join(tmpdir(),'html-scope-'));
  try {
    const {sessions,calls,server}=setup(root);
    servers.push(server);
    const s=await sessions.create({folder:root,parentId:1,harness:'claude',model:'test',reasoning:null});
    const path=join(root,'source.html');
    await writeFile(path,'<p>PRIVATE</p>');
    s.send('PRIVATE', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
    calls[0].start();
    const {id}=s.previewHtml(root,{action:'create',title:'Private'},path) as {id:string};
    expect(s.previewHtml(root,{action:'list'})).toHaveLength(1);
    calls[0].answer('done');
    await flush();
    sessions.sendToSpecialist(s.id,'TASK',{delegated:true});
    calls[1].start();
    expect(s.previewHtml(root,{action:'list'})).toEqual([]);
    expect(()=>s.previewHtml(root,{action:'checkout',id})).toThrow('Документ не найден');
    expect(()=>s.previewHtml(root,{action:'update',id,baseVersion:1},path)).toThrow('Документ не найден');
  } finally {await rm(root,{recursive:true,force:true});}
});


for (const [protocol,target] of [[2,'rostics_demo'],[3,'ru.kfc.kfc_delivery']] as const) {
test('Android v' + protocol + ' доступен только в принятом текстовом ходе владельца и не переносится в следующий', async () => {
  const {sessions,android,callTool,calls,server,rpc} = setup();
  servers.push(server);
  const main = sessions.get(1);
  const events:any[] = [];
  const screen = crypto.randomUUID();
  const phone = (event:any) => {
    events.push(event);
    if (event.type !== 'android_action') return;
    if (protocol === 3) expect(android.check(phone,event.id).allowed).toBe(true);
    android.reply(phone,event.id,'verified',{screen,elements:[]});
  };
  android.register(phone,[target],protocol);
  const capabilities = async () => (await callTool(1,'android_action',{action:'capabilities'})).data;
  const start = () => {
    main.send('Проверь тестовые купоны', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:phone,androidRegistration:android.registrationFor(phone)} });
    calls.at(-1)!.start();
  };
  expect((await capabilities()).installed).toEqual([]);
  start();
  const tools = (await rpc(1,'tools/list')).body.result.tools;
  const schema = tools.find((t:any) => t.name === 'android_action').inputSchema.properties;
  if (protocol === 2) expect(schema.target.enum).toContain(target);
  else {
    expect(target).toMatch(new RegExp(schema.target.pattern));
    expect(schema.action.enum).not.toContain('swipe_up');
  }
  const internal = createDispatcher(sessions,{android,device:phone});
  expect(JSON.stringify(internal.schemas())).not.toContain('rostics_demo');
  const info = await capabilities();
  expect(info).toMatchObject({protocol,installed:[target]});
  const args = {target,registration:info.registration,action:protocol === 3 ? 'open' : 'inspect'};
  await expect(internal.execute('android_action',args)).rejects.toThrow();
  expect(events).toHaveLength(0);
  expect((await callTool(1,'android_action',args)).data).toMatchObject({status:'verified',screen,elements:[]});
  calls[0].answer('готово');
  await flush();
  start();
  expect((await callTool(1,'android_action',{...args,action:'back',screen})).isError).toBe(true);
  expect((await callTool(1,'android_action',args)).isError).toBe(true);
  expect(events).toHaveLength(2);
  expect(events[1]).toEqual({type:'android_revoke',registration:info.registration});
  calls[1].answer('готово');
  await flush();
});

for (const end of ['stop','interrupt','finish']) test('Android v' + protocol + ' отзывает незавершённое действие при ' + end, async () => {
  const {sessions,android,callTool,calls,server} = setup();
  servers.push(server);
  const main = sessions.get(1);
  const sent = Promise.withResolvers<string>();
  const revoked:object[] = [];
  const phone = (event:any) => {
    if (event.type === 'android_action') sent.resolve(event.id);
    else revoked.push(event);
  };
  const {registration} = android.register(phone,[target],protocol)!;
  main.send('Проверь купоны', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:phone,androidRegistration:android.registrationFor(phone)} });
  calls[0].start();
  const info = await callTool(1,'android_action',{action:'capabilities'});
  expect(info.data.registration).toBe(registration);
  const result = callTool(1,'android_action',{action:'open',target,registration});
  const id = await sent.promise;
  expect(android.check(phone,id)).toEqual({allowed:true});
  if (end === 'stop') sessions.stop(1);
  else if (end === 'interrupt') main.interrupt();
  else {
    calls[0].answer('готово');
    await flush();
  }
  expect(android.check(phone,id)).toEqual({allowed:false});
  expect(android.registrationFor(phone)).toBeUndefined();
  android.reply(phone,id,'verified',{screen:crypto.randomUUID(),elements:[]});
  expect((await result).isError).toBe(true);
  if (end !== 'finish') calls[0].end(false);
  await flush();
  expect(revoked).toEqual([{type:'android_revoke',registration}]);
});
}

for (const mode of [false,true]) test('медленное тело android_action не переходит в новый текстовый ход, reply_to_user=' + mode, async () => {
  const {sessions,android,calls,server,callTool} = setup();
  servers.push(server);
  sessions.setExperimentalMode(mode);
  const main = sessions.get(1);
  const events:object[] = [];
  const {registration} = android.register(e => events.push(e),['telegram'])!;
  main.send('первый');
  calls[0].start();
  const headers = {host:server.url.host,authorization:'Bearer ' + calls[0].options.mcpToken};
  const delayed = () => {
    let stream!:ReadableStreamDefaultController;
    const body = new ReadableStream({start(c) { stream = c; }});
    const result = server.fetch(new Request(server.url + 'mcp/1',{method:'POST',headers,body}));
    return () => {
      stream.enqueue(Buffer.from(JSON.stringify({id:1,method:'tools/call',params:{
        name:'android_action',arguments:{target:'telegram',action:'open',registration},
      }})));
      stream.close();
      return result;
    };
  };
  const idle = delayed();
  const next = delayed();
  calls[0].answer('готово');
  await flush();
  const response = await idle();
  if (mode) expect(response.status).toBe(401);
  else {
    expect(response.status).toBe(200);
    expect((await response.json() as any).result.isError).toBe(true);
  }
  main.send('второй');
  calls[1].start();
  expect(calls[1].options.mcpToken).not.toBe(calls[0].options.mcpToken);
  expect((await next()).status).toBe(401);
  expect((await callTool(1,'list')).isError).toBe(false);
  expect(events).toHaveLength(0);
  calls[1].answer('готово');
  await flush();
});

test('Android v3 отзывает согласие после первого принятого текста даже без вызова MCP', async () => {
  const {sessions,android,callTool,calls,server} = setup();
  servers.push(server);
  const main = sessions.get(1);
  const events:object[] = [];
  const phone = (event:object) => events.push(event);
  const {registration} = android.register(phone,['ru.kfc.kfc_delivery'],3)!;
  const start = () => {
    main.send('Привет', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:phone,androidRegistration:android.registrationFor(phone)} });
    calls.at(-1)!.start();
  };
  start();
  calls[0].answer('Привет');
  await flush();
  expect(events).toEqual([{type:'android_revoke',registration}]);
  start();
  const info = await callTool(1,'android_action',{action:'capabilities'});
  expect(info.data).toMatchObject({available:false,installed:[]});
  calls[1].answer('Готово');
  await flush();
});

for (const late of ['до принятия','после принятия']) test('Android v3 не даёт уже запущенному ходу новую регистрацию ' + late, async () => {
  const {sessions,android,callTool,calls,server} = setup();
  servers.push(server);
  const main = sessions.get(1);
  const events:object[] = [];
  const phone = (event:object) => events.push(event);
  const target = 'ru.kfc.kfc_delivery';
  const send = () => main.send('Проверь купоны', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:phone,androidRegistration:android.registrationFor(phone)} });
  const capabilities = async () => (await callTool(1,'android_action',{action:'capabilities'})).data;
  android.register(phone,[target],3);
  send();
  if (late === 'после принятия') calls[0].start();
  const {registration} = android.register(phone,[target],3)!;
  if (late === 'до принятия') calls[0].start();
  expect(await capabilities()).toMatchObject({available:false,installed:[]});
  expect((await callTool(1,'android_action',{action:'open',target,registration})).isError).toBe(true);
  calls[0].answer('Нет доступа');
  await flush();
  expect(events).toEqual([]);
  send();
  calls[1].start();
  expect(await capabilities()).toMatchObject({available:true,installed:[target],registration});
  calls[1].answer('Готово');
  await flush();
  expect(events).toEqual([{type:'android_revoke',registration}]);
});

test('Android v3 сохраняет согласие до принятого текста владельца при служебном ходе', async () => {
  const {sessions,android,callTool,calls,server} = setup();
  servers.push(server);
  const main = sessions.get(1);
  const events:object[] = [];
  const phone = (event:object) => events.push(event);
  const {registration} = android.register(phone,['ru.kfc.kfc_delivery'],3)!;
  main.send('Служебное сообщение');
  calls[0].start();
  calls[0].answer('Готово');
  await flush();
  expect(events).toEqual([]);
  main.send('Открой приложение', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:phone,androidRegistration:android.registrationFor(phone)} });
  calls[1].options.onDispatching();
  const capabilities = async () => (await callTool(1,'android_action',{action:'capabilities'})).data;
  expect(await capabilities()).toMatchObject({available:false,installed:[]});
  calls[1].options.onAccepted();
  expect(await capabilities()).toMatchObject({available:true,registration});
  calls[1].answer('Готово');
  await flush();
  expect(events).toEqual([{type:'android_revoke',registration}]);
});

for (const timing of ['active','late','pending']) test('Android v3 отзывает согласие при уточнении владельца через steer: ' + timing, async () => {
  const {sessions,android,callTool,calls,server} = setup();
  servers.push(server);
  const main = sessions.get(1);
  const target = 'ru.kfc.kfc_delivery';
  const events:any[] = [];
  const sent = Promise.withResolvers<string>();
  const phone = (event:any) => {
    events.push(event);
    if (event.type === 'android_action') sent.resolve(event.id);
  };
  const send = (steer = false) => main.send('Проверь купоны', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer,peer:phone,androidRegistration:android.registrationFor(phone)} });
  const capabilities = async () => (await callTool(1,'android_action',{action:'capabilities'})).data;
  const register = () => android.register(phone,[target],3)!.registration;
  let registration = timing === 'active' ? register() : '';
  send();
  calls[0].start();
  const ack = Promise.withResolvers<'accepted'>();
  calls[0].options.onSteer!(async (_,dispatch) => { dispatch(); return ack.promise; });
  if (timing === 'late') registration = register();
  const job = timing === 'active' ? callTool(1,'android_action',{action:'open',target,registration}) : undefined;
  if (job) {
    expect(android.check(phone,await sent.promise).allowed).toBe(true);
  }
  send(true);
  await flush();
  if (timing === 'pending') registration = register();
  if (job) expect(android.check(phone,events[0].id).allowed).toBe(false);
  ack.resolve('accepted');
  await flush();
  expect(events.at(-1)).toEqual({type:'android_revoke',registration});
  if (job) expect((await job).data.status).toBe('disconnected');
  expect((await capabilities()).available).toBe(false);
  calls[0].answer('Готово');
  await flush();
  send();
  calls[1].start();
  expect((await capabilities()).available).toBe(false);
  calls[1].answer('Готово');
  await flush();
});

test('Android v3 не выдаёт управление уточнению, которое стало отдельным ходом', async () => {
  const {sessions,android,callTool,calls,server} = setup();
  servers.push(server);
  const main = sessions.get(1);
  const events:object[] = [];
  const phone = (event:object) => events.push(event);
  main.send('Первый запрос', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
  calls[0].start();
  main.send('Уточнение', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} });
  const {registration} = android.register(phone,['ru.kfc.kfc_delivery'],3)!;
  calls[0].answer('Готово');
  await flush();
  calls[1].start();
  expect(events).toEqual([{type:'android_revoke',registration}]);
  expect((await callTool(1,'android_action',{action:'capabilities'})).data.available).toBe(false);
  calls[1].answer('Готово');
  await flush();
});

test('Android v3 отзывает доступ при локальном ответе без запуска агента', () => {
  const {sessions,android,calls,server} = setup();
  servers.push(server);
  const events:object[] = [], cards:object[] = [];
  const phone = (event:object) => events.push(event);
  const {registration} = android.register(phone,['org.example.catalog'],3)!;
  sessions.get(1).send('Сразу обновляй, запомни это', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:event => cards.push(event)} });
  expect(cards[0]).toMatchObject({type:'ownerMemory'});
  expect(calls).toHaveLength(0);
  expect(events).toEqual([{type:'android_revoke',registration}]);
});

test('Android v3 отзывает позднюю регистрацию при срочном тексте и не расходует новую на дубле', () => {
  const {sessions,android,calls,server} = setup();
  servers.push(server);
  const main = sessions.get(1);
  main.send('Первый запрос', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: true });
  calls[0].start();
  const events:object[] = [];
  const phone = (event:object) => events.push(event);
  const register = () => android.register(phone,['org.example.catalog'],3)!.registration;
  const registration = register();
  const id = crypto.randomUUID();
  const urgent = () => main.send('Прерви задачу', [], { immediate: true, inputFiles: [], clientMessageId: id, ownerInput: true });
  urgent();
  expect(events).toEqual([{type:'android_revoke',registration}]);
  const next = register();
  urgent();
  expect(android.registrationFor(phone)).toBe(next);
});

test('Android v3: два клиента, чужой сокет и MCP без сокета не получают согласие телефона', async () => {
  const {sessions,android,calls,server,callTool} = setup();
  servers.push(server);
  const main = sessions.get(1);
  const phone = (_:object) => {};
  const tab = (_:object) => {};
  const target = 'ru.kfc.kfc_delivery';
  const info = async () => (await callTool(1,'android_action',{action:'capabilities'})).data;
  for (const peer of [tab,undefined,phone]) {
    const {registration} = android.register(phone,[target],3)!;
    main.send('Проверь каталог', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer,androidRegistration:peer === phone ? undefined : registration} });
    calls.at(-1)!.start();
    expect(await info()).toMatchObject({available:false,installed:[]});
    expect((await callTool(1,'android_action',{action:'open',target,registration})).isError).toBe(true);
    calls.at(-1)!.answer('Отказ');
    await flush();
  }
});

test('Android v3: два телефона, переподключение до приёма, потерянный ACK и обычный текст', async () => {
  const {sessions,android,calls,server,callTool} = setup();
  servers.push(server);
  const main = sessions.get(1);
  const events:any[] = [];
  const phone = (event:object) => events.push(event);
  const other = (_:object) => {};
  const target = 'org.example.catalog';
  const register = (peer:typeof other) => android.register(peer,[target],3)!.registration;
  const send = (peer:typeof other,androidRegistration:string,id=crypto.randomUUID()) =>
    main.send('Проверь каталог', [], { inputFiles: [], clientMessageId: id, ownerInput: {peer,androidRegistration,steer:true} });
  const info = async () => (await callTool(1,'android_action',{action:'capabilities'})).data;
  const old = register(other);
  const lost = crypto.randomUUID();
  send(other,old,lost);
  android.remove(other);
  const registration = register(phone);
  send(phone,registration,lost);
  expect(calls).toHaveLength(1);
  calls[0].start();
  expect(await info()).toMatchObject({available:false,installed:[]});
  calls[0].answer('Отказ');
  await flush();
  send(phone,old);
  calls[1].start();
  expect(await info()).toMatchObject({available:false});
  calls[1].answer('Отказ');
  await flush();
  register(other);
  send(other,registration);
  android.remove(other);
  calls[2].start();
  expect(await info()).toMatchObject({available:false});
  calls[2].answer('Отказ');
  await flush();
  const id = crypto.randomUUID();
  send(phone,registration,id);
  calls[3].start();
  send(other,registration,id);
  expect(await info()).toMatchObject({available:true,registration,installed:[target]});
  expect(events).toHaveLength(0);
  calls[3].answer('Готово');
  await flush();
  expect(events).toEqual([{type:'android_revoke',registration}]);
  expect(calls).toHaveLength(4);
});

test('Android v3: сообщение из очереди не получает согласие даже на том же сокете', async () => {
  const {sessions,android,calls,server,callTool} = setup();
  servers.push(server);
  const main = sessions.get(1);
  main.send('Первый запрос');
  calls[0].start();
  const phone = (_:object) => {};
  const register = () => android.register(phone,['org.example.catalog'],3)!.registration;
  main.send('Запрос в очередь', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:phone,androidRegistration:register()} });
  expect(android.registrationFor(phone)).toBeUndefined();
  const next = register();
  calls[0].answer('Первый ответ');
  await flush();
  calls[1].start();
  expect((await callTool(1,'android_action',{action:'capabilities'})).data.available).toBe(false);
  expect(android.registrationFor(phone)).toBe(next);
  calls[1].answer('Второй ответ');
  await flush();
});

test('Android v3: ожидание выбора модели отзывает резерв до повторного запуска', async () => {
  const {sessions,android,calls,server,callTool} = setup();
  servers.push(server);
  const main = sessions.get(1);
  const phone = (_:object) => {};
  const {registration} = android.register(phone,['org.example.catalog'],3)!;
  let waiting = true;
  const policy = main['switches']!;
  policy.requiresRoute = () => waiting;
  policy.check = async () => ({delay:0});
  main.send('Проверь каталог', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:phone,androidRegistration:registration} });
  await flush();
  expect(calls).toHaveLength(0);
  expect(android.registrationFor(phone)).toBeUndefined();
  waiting = false;
  main.resumePending();
  calls[0].start();
  expect((await callTool(1,'android_action',{action:'capabilities'})).data.available).toBe(false);
  calls[0].answer('Отказ');
  await flush();
});

for (const protocol of [3,4] as const) test('Android v'+protocol+': диктовка отзывает согласие до ACK steer',async()=>{
  const {sessions,android,calls,server,db,callTool}=setup();
  servers.push(server);
  const {LiveChat}=await import('./live-chat');
  const main=sessions.get(1);
  const events:object[]=[];
  const phone=(event:object)=>events.push(event);
  const {registration}=android.register(phone,protocol===4?[]:['ru.kfc.kfc_delivery'],protocol,protocol===4)!;
  main.send('Проверь каталог', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:phone,androidRegistration:registration,steer:true} });
  calls[0].start();
  const available=async()=> (await callTool(1,'android_action',{action:'capabilities'})).data.available;
  expect(await available()).toBe(true);
  const ack=Promise.withResolvers<'accepted'>();
  const received:string[]=[];
  calls[0].options.onSteer!(async(text,dispatch)=>{dispatch();received.push(text);return ack.promise;});
  try {
    new LiveChat(sessions,db).send('Уточнение','test-dictation',1);
    expect(events).toEqual([{type:'android_revoke',registration}]);
    expect(await available()).toBe(false);
    expect(received).toEqual(['Уточнение']);
  } finally {
    ack.resolve('accepted');
    await flush();
    calls[0].answer('Готово');
    await flush();
  }
});

test('Android кадры — HTTP MCP возвращает только разрешённый JPEG и одноразовую прокрутку', async () => {
  const {sessions,android,callTool,calls,server,rpc,db} = setup();
  servers.push(server);
  sessions.get(1).configure('codex','test',null);
  const target = 'sample.catalog';
  const image = Buffer.from([255,216,255, ...Array(128).fill(0),255,217]).toString('base64');
  const sent:string[] = [];
  const phone = (event:any) => {
    if (event.type !== 'android_action') return;
    sent.push(event.action);
    expect(android.check(phone,event.id).allowed).toBe(true);
    android.reply(phone,event.id,'verified',event.action==='open'
      ? {screen:crypto.randomUUID(),elements:[]} : {image,more:event.action==='screenshot'});
  };
  const {registration} = android.register(phone,[target],3,false,true)!;
  const ask = (action:string,extra={}) => rpc(1,'tools/call',{name:'android_action',arguments:{action,target,registration,...extra}});
  sessions.get(1).send('Покажи меню', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer:phone,androidRegistration:registration} });
  calls[0].start();
  const cap = await callTool(1,'android_action',{action:'capabilities'});
  expect(cap.data.actions).toEqual(['open','screenshot','screenshot_next']);
  expect((await ask('screenshot')).body.result.isError).toBe(true);
  await ask('open');
  const {content} = (await ask('screenshot')).body.result;
  expect(content[1]).toEqual({type:'image',mimeType:'image/jpeg',data:image});
  expect(content[0].text).not.toContain(image);
  const {screen} = JSON.parse(content[0].text);
  expect((await ask('screenshot_next',{screen:'stale'})).body.result.isError).toBe(true);
  expect((await ask('screenshot_next',{screen})).body.result.content[1].data).toBe(image);
  expect((await ask('screenshot_next',{screen})).body.result.isError).toBe(true);
  expect(sent).toEqual(['open','screenshot','screenshot_next']);
  calls[0].options.onEvent({method:'item/completed',params:{item:{type:'mcpToolCall',result:{content}}}});
  expect(calls[0].options.ephemeralFrames).toBe(true);
  expect(calls[0].options.resumeId).toBeNull();
  const options = calls[0].options;
  options.onSessionId('never-resume');
  expect(sessions.get(1).info.harness_session_id).not.toBe('never-resume');
  for (const delta of [image.slice(0,40),image.slice(40)])
    options.onEvent({method:'item/agentMessage/delta',params:{delta}});
  options.onEvent({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'Крылья 249 ₽',extra:image}}});
  options.onEvent({method:'turn/completed',params:{turn:{status:'completed',items:[{content}]}}});
  expect(JSON.stringify(db.query("SELECT json FROM events").values())).not.toContain(image.slice(0,40));
  expect(JSON.stringify(db.query("SELECT json FROM events").values())).not.toContain(image.slice(40));
  expect(JSON.stringify(db.query("SELECT json FROM events").values())).toContain('Крылья 249 ₽');
  calls[0].end(true);
  await flush();
});

test('Android кадры — обычный harness не получает доступ к снимку', async () => {
  const {sessions,android,calls,server} = setup();
  servers.push(server);
  sessions.get(1).configure('claude','test',null);
  const peer = () => {};
  const {registration} = android.register(peer,['sample.catalog'],3,false,true)!;
  sessions.get(1).send('Покажи меню', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer,androidRegistration:registration} });
  await flush();
  expect(android.registrationFor(peer)).toBeUndefined();
  expect(calls.length).toBe(0);
});

for (const mode of [true,false]) test('Кадры меню изолированы от записи через инструменты, experimental='+mode, async () => {
  const {sessions,android,calls,server,db,callTool,rpc} = setup();
  servers.push(server);
  sessions.setExperimentalMode(mode);
  const main = sessions.get(1);
  main.configure('codex','test',null);
  const original = main.context.mcpToken;
  const peer = () => {};
  const {registration} = android.register(peer,['sample.catalog'],3,false,true)!;
  main.send('Покажи меню', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer,androidRegistration:registration} });
  calls[0].start();
  const token = calls[0].options.mcpToken;
  const marker = Buffer.from('synthetic-menu-no-storage-'.repeat(8)).toString('base64');
  const reply = await callTool(1,'reply_to_user',{text:marker});
  expect(db.query('SELECT count(*) FROM events WHERE instr(json, ?) > 0').values(marker)).toEqual([[0]]);
  expect(reply.isError).toBe(true);
  expect((await callTool(1,'send_file',{path:marker})).isError).toBe(true);
  expect((await rpc(1,'tools/list')).body.result.tools.map((v:any)=>v.name)).toEqual(['android_action']);
  expect(calls[0].options.todoKey).toBeUndefined();
  expect(token).not.toBe(original);
  expect(sessions.authorizeMcp(1,'Bearer '+original)).toBe(false);
  calls[0].options.onEvent({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'Крылья 249 ₽'}}});
  calls[0].options.onEvent({method:'turn/completed',params:{turn:{status:'completed'}}});
  calls[0].end(true);
  await flush();
  expect(sessions.authorizeMcp(1,'Bearer '+token)).toBe(false);
  expect((await rpc(1,'tools/list')).body.result.tools.length).toBeGreaterThan(1);
});

test('memory_propose · обрыв WebSocket до вызова инструмента не считается доставкой', async () => {
  const {sessions,server,calls,callTool}=setup();
  servers.push(server);
  const closed=Promise.withResolvers<void>();
  const live=Bun.serve({
    hostname:'127.0.0.1', port:0,
    fetch(req, socket) { if (!socket.upgrade(req)) return new Response(null,{status:400}); },
    websocket:{
      message(ws) {
        const peer=(message:object)=>{ ws.send(JSON.stringify(message)); };
        ws.data=peer;
        sessions.get(1).send('Предложи запись в память', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer} });
        calls[0].start();
        ws.send('accepted');
      },
      close(ws) {
        sessions.facts.ownerMemory.disconnect(ws.data as (m:object)=>void,'demo');
        closed.resolve();
      },
    },
  });
  const client=new WebSocket('ws://127.0.0.1:'+live.port);
  try {
    client.onopen=()=>client.send('start');
    client.onmessage=()=>client.close();
    await closed.promise;
    const result=await callTool(1,'memory_propose',{text:'Синтетический факт'});
    expect(result.isError).toBe(true);
    expect(result.data).toContain('Карточка не отправлена');
    expect(sessions.facts.ownerFacts().facts).toHaveLength(0);
  } finally { client.close(); live.stop(true); calls[0]?.end(true); }
});

test('memory_propose · только текущая явная просьба владельца, без записи и повторов',async()=>{
  const {sessions,server,calls,callTool,rpc}=setup();
  servers.push(server);
  expect((await rpc(1,'tools/list')).body.result.tools.some((t:any)=>t.name==='memory_propose')).toBe(true);
  const main=sessions.get(1), cards:any[]=[], peer=(m:any)=>cards.push(m);
  const offer=()=>callTool(1,'memory_propose',{text:'Не дублировать отчёты'});
  const send=(text:string)=>main.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {peer} });
  send('Расскажи о памяти');
  calls[0].start();
  expect((await offer()).isError).toBe(true);
  calls[0].answer('готово');
  await flush();
  send('Предложи запись в память по предыдущему ответу');
  calls[1].start();
  expect((await offer()).isError).toBe(false);
  expect((await offer()).isError).toBe(true);
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({type:'ownerMemory',value:'Не дублировать отчёты'});
  expect(sessions.facts.ownerFacts().facts).toHaveLength(0);
  calls[1].end(true);
});

test('Чистый чат — шесть отдельных файлов и один адресный ответ при повторе MCP', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clean-send-file-'));
  try {
    const {db,sessions,server,calls,callTool} = setup(root);
    servers.push(server);
    sessions.setExperimentalMode(true);
    sessions.get(1).send('Пришли материалы');
    calls[0].start();
    for (let i=0;i<6;i++) {
      const path=join(root,'файл-'+i+'.txt');
      await writeFile(path,'образец '+i);
      expect((await callTool(1,'send_file',{path,caption:i%2?'Материал':i===2?'NO_REPLY':''})).isError).toBe(false);
    }
    for (let i=0;i<2;i++) expect((await callTool(1,'reply_to_user',{text:'Готово'})).isError).toBe(false);
    calls[0].answer('Готово');
    await Bun.sleep(0);
    const read=()=>chatPage(db,1,undefined,undefined,true).messages;
    const page=read();
    expect(page.map(m=>m.text)).toEqual(['Пришли материалы','','Материал','','Материал','','Материал','Готово']);
    const files=page.flatMap(m=>m.kind==='agent'?m.files??[]:[]);
    expect(new Set(files.map(f=>f.id)).size).toBe(6);
    for(const [i,file] of files.entries())
      expect(await readFile(join(root,'files',file.id,file.name),'utf8')).toBe('образец '+i);
    expect(read()).toEqual(page);
  } finally {await rm(root,{recursive:true,force:true})}
});

test('LiveKit Native с Sessions: аудио, один вызов, согласие, фоновый ответ и перебивание',async()=>{
  const {db,sessions,calls}=setup();
  const voice=new VoiceCalls(db,()=>{}),events:any[]=[],sent:any[]=[],history:any[]=[];
  const owner=(e:any)=>events.push(e);
  const model='voice-livekit/'+crypto.randomUUID()+'/openai/gpt-realtime-2.1';
  const account={options:()=>[{id:model,name:'openai/gpt-realtime-2.1'}],resolve:()=>({model:'openai/gpt-realtime-2.1',key:'test'})};
  const cmd={id:1,callId:crypto.randomUUID(),streamId:crypto.randomUUID(),model,voice:'cedar'};
  voice.start(cmd,owner);
  const ws:any={readyState:1,bufferedAmount:0,close(){},send(s:string){sent.push(JSON.parse(s));}};
  const rt=new Realtime(voice,e=>history.push(e),{},url=>{
    expect(url.hostname).toBe('agent-gateway.livekit.cloud');
    return ws;
  },{list:()=>[]} as any,undefined,undefined,undefined,account as any,async()=>{throw Error('Piper');},sessions);
  const receive=(type:string,extra={})=>ws.onmessage({data:JSON.stringify({type,...extra})});
  const pcm=Buffer.alloc(9600).toString('base64');
  try {
    const ready=rt.start(cmd,owner);
    ws.onopen();
    expect(sent[0].session.audio.output.voice).toBe('cedar');
    expect(sent[0].session.instructions).not.toContain('Распознай');
    receive('session.updated',{session:{audio:{output:{voice:'cedar'}}}});
    await ready;
    const stream=rt.stream(cmd,owner);
    function ask(text:string) {
      const id=crypto.randomUUID();
      stream.audio(pcm,id);
      expect(sent.at(-1)).toEqual({type:'input_audio_buffer.append',audio:pcm});
      stream.commit(id);
      receive('input_audio_buffer.committed',{item_id:id});
      receive('conversation.item.input_audio_transcription.completed',{item_id:id,transcript:text});
      expect(sent.at(-1).response.tools[0].name).toBe('delegate_to_secretary');
      receive('response.created',{response:{id}});
      return id;
    }
    function answer(id:string,text:string) {
      receive('response.output_audio.delta',{response_id:id,item_id:id,delta:'AAA='});
      receive('response.output_audio_transcript.done',{response_id:id,item_id:id,transcript:text});
      receive('response.done',{response:{id,status:'completed'}});
    }
    const first=ask('Привет');
    answer(first,'Здравствуйте');
    stream.played(first);
    expect(history.map(e=>e.result ?? e.message.content)).toEqual(['Привет','Здравствуйте']);
    const mixed=ask('Ещё вопрос');
    receive('response.output_audio.delta',{response_id:mixed,item_id:'mixed',delta:'AAA='});
    receive('response.done',{response:{id:mixed,status:'completed',output:[{type:'function_call',name:'delegate_to_secretary',arguments:'{}',call_id:'mixed'}]}});
    expect(events.some(e=>e.kind==='audio' && e.turnId===mixed || e.kind==='proposal')).toBeFalse();
    const id=ask('Поручи проверить расписание');
    const tool={response:{id,status:'completed',output:[{type:'function_call',name:'delegate_to_secretary',arguments:'{}',call_id:'abc'}]}};
    receive('response.done',tool);
    receive('response.done',tool);
    expect(sent.at(-1).item.call_id).toBe('abc');
    expect(calls).toHaveLength(0);
    const accept=async(action:string)=>{
      const offer=events.findLast(e=>e.kind==='proposal');
      expect(offer.action).toBe(action);
      const decision={action,token:offer.token,text:'',task:0};
      await stream.decision(decision);
      await expect(stream.decision(decision)).rejects.toThrow();
    };
    await accept('handoff');
    await flush();
    expect(calls).toHaveLength(1);
    calls[0].start();
    const next=ask('Как дела?');
    const result='Встреча в среду';
    calls[0].answer(result);
    await flush();
    expect(JSON.stringify(sent)).not.toContain(result);
    await accept('speak');
    expect(JSON.stringify(sent)).not.toContain(result);
    answer(next,'Хорошо');
    stream.played(next);
    expect(sent.at(-1).response.instructions).toContain(result);
    const report=events.findLast(e=>e.kind==='answer').turnId;
    receive('response.created',{response:{id:'report'}});
    answer('report',result);
    expect(events.some(e=>e.kind==='audio' && e.turnId===report)).toBe(true);
    stream.cancel(0,report);
    expect(sent.at(-1).type).toBe('conversation.item.truncate');
    expect(events.some(e=>e.kind==='secretaryAudio')).toBe(false);
    expect(calls).toHaveLength(1);
  } finally {rt.close(owner);voice.close(owner);}
});

for (const source of ['exception','adapter','codex','guard']) for (const accepted of [false,true]) {
  if (source === 'guard' && accepted) continue;
  test('Worker без повтора: '+source+', accepted='+accepted, async () => {
    const env = setup();
    servers.push(env.server);
    const {callTool,calls,sessions} = env;
    const resources = (await callTool(1,'list')).data.resources;
    expect(resources.scope).toBe('host');
    expect(resources.workers.mode).toBeDefined();
    const spec = (await callTool(1,'send',{name:'Build',folder:'/tmp',message:'Сборка'})).data.id;
    calls[0].start();
    calls[0].end(false);
    await flush();
    const worker = (await callTool(spec,'send',{name:'Compile',message:'Скомпилируй'})).data.id;
    if (accepted) calls[1].start();
    const code = accepted ? 'ENOMEM' : 'EMFILE';
    if (source === 'guard') {
      const { WorkerPressure } = await import('./resources');
      calls[1].fail(new WorkerPressure('MEMORY_RESERVE'));
    } else if (source === 'codex') {
      calls[1].options.onEvent({method:'turn/completed',params:{turn:{status:'failed',error:{code,message:'private path'}}}});
      calls[1].end(false);
    } else if (source === 'adapter') {
      calls[1].options.onEvent({type:'result',is_error:true,error:{code},result:'private path'});
      calls[1].end(false);
    } else calls[1].fail(Object.assign(new Error('private path'),{code}));
    await flush();
    expect(sessions.get(worker).queue.select('retry').items).toHaveLength(0);
    expect(calls).toHaveLength(3);
    const errors = chatPage(env.db,worker).messages.filter(m=>m.kind === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({resourceNotice:true});
    expect(errors[0].text).toStartWith(accepted ? 'Работа остановилась.' : 'Не удалось начать работу.');
    expect(calls[2].text).toContain(source === 'guard' ? '128 МиБ' : code);
    expect(calls[2].text).toContain(accepted ? 'Работа Worker прервана' : 'Worker не запущен');
    expect(calls[2].text).not.toContain('private path');
    calls[2].start();
    calls[2].answer('Компиляция остановлена');
    await flush();
    expect(calls[3].text).toContain('Компиляция остановлена');
  });
}

for (const stage of ['guard','oom','adapter']) {
  test('Specialist сообщает Secretary о нехватке памяти без повтора: '+stage, async () => {
    const env = setup();
    servers.push(env.server);
    const {calls,sessions,callTool} = env;
    const id = (await callTool(1,'send',{name:'Build',folder:'/tmp',message:'Сборка'})).data.id;
    const { WorkerPressure } = await import('./resources');
    if (stage !== 'guard') calls[0].start();
    if (stage === 'adapter') {
      calls[0].options.onEvent({type:'result',is_error:true,error:{code:'ENOMEM',message:''},result:'private path'});
      calls[0].end(false);
    } else calls[0].fail(new WorkerPressure(stage === 'guard' ? 'MEMORY_RESERVE':'OOM'));
    await flush();
    expect(sessions.get(id).queue.select('retry').items).toHaveLength(0);
    const errors = chatPage(env.db,id).messages.filter(m=>m.kind === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({resourceNotice:true});
    expect(errors[0].text).toStartWith(stage === 'guard' ? 'Не удалось начать работу.' : 'Работа остановилась.');
    expect(calls).toHaveLength(2);
    expect(calls[1].text).toContain('Specialist');
    expect(calls[1].text).not.toContain('private path');
  });
}
test('Specialist с Host создаёт Worker в VM и продолжает по id, worktree остаётся на Host',async()=>{
  const vm={id:'n/vm',parentNodeId:'n',name:'Mac VM',online:true,home:'/workspace',platform:'linux',harnesses:['codex']};
  const {server,sessions,callTool}=setup(undefined,undefined,undefined,undefined,[vm]);
  servers.push(server);
  const parent=await sessions.create({folder:'/project',parentId:1,harness:'codex',model:'test',reasoning:null});
  const task={name:'info',node:vm.name,message:'uname'};
  expect((await callTool(parent.id,'send',{...task,worktree:true})).isError).toBe(true);
  const result=await callTool(parent.id,'send',task);
  expect(result.isError).not.toBe(true);
  expect(sessions.get(result.data.id).info).toMatchObject({node_id:vm.id,folder:'/workspace',parent_id:parent.id});
  expect((await callTool(parent.id,'send',{id:result.data.id,message:'ps'})).isError).not.toBe(true);
});

for (const busy of [false, true]) test(busy
  ? 'HTTP MCP: четыре отчёта исходного запроса после ACK нового ввода владельца в том же ходе'
  : 'HTTP MCP: пять защищённых отчётов приходят ровно один раз до финала Secretary', async () => {
  const {server, sessions, calls, db, callTool} = setup();
  servers.push(server);
  const secretary = sessions.get(1);
  secretary.send('MAIN', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
  calls[0].start();
  const root = secretary.requestSource!;
  const count = busy ? 4 : 5;
  const ownerAck = Promise.withResolvers<'accepted'>();
  const live: string[] = [];
  calls[0].options.onSteer!(async (text, dispatch) => {
    dispatch();
    live.push(text);
    if (busy && text === 'OWNER-PRIVATE') return ownerAck.promise;
    return 'accepted';
  });
  const steps: number[] = [];
  for (let i = 1; i <= count; i++) {
    const task = {...creationRequest(), name:'S'+i};
    const result = await callTool(1, 'send', task);
    expect(result.isError).toBe(false);
    const {id, queueId} = result.data;
    calls[i].start();
    expect((await callTool(1, 'send', task)).data).toMatchObject({id, queueId});
    expect(db.query('SELECT root,owner FROM assignment_watch WHERE step=?').values(queueId)).toEqual([[root,id]]);
    steps.push(queueId);
  }
  const leaked: string[] = [];
  for (const specialist of calls.slice(1)) {
    specialist.options.onSteer!(async (text, dispatch) => {
      dispatch();
      leaked.push(text);
      return 'accepted';
    });
  }
  const owner = busy ? secretary.send('OWNER-PRIVATE', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {steer:true} }) : root;
  if (busy) await Bun.sleep(0);
  for (let i = 1; i <= count; i++) {
    calls[i].answer('RESULT-'+i);
    await Bun.sleep(0);
  }
  const receipts = db.query(`SELECT parent,turn_id,state FROM request_steps
    WHERE session=1 AND kind='report' ORDER BY parent`);
  expect(receipts.values().map(row => row[0])).toEqual(steps);
  if (busy) {
    ownerAck.resolve('accepted');
    expect(live).toEqual(['OWNER-PRIVATE']);
    expect(receipts.values()).toEqual(steps.map(step => [step,null,'queued']));
    await Bun.sleep(0);
    expect(db.query("SELECT id,turn_id FROM request_steps WHERE kind='request' AND state='accepted' ORDER BY id").values())
      .toEqual([[root,root],[owner,root]]);
  }
  const reports = live.slice(busy ? 1 : 0);
  expect(reports).toHaveLength(count);
  expect(reports.join('')).not.toContain('OWNER-PRIVATE');
  expect(leaked).toEqual([]);
  reports.forEach((text,i) => expect(text.match(/RESULT-\d+/g)).toEqual(['RESULT-'+(i+1)]));
  expect(receipts.values()).toEqual(steps.map(step => [step,root,'accepted']));
  expect(db.query(`SELECT w.step FROM assignment_watch w
    JOIN request_steps s ON s.id=w.step AND s.session=w.owner
    WHERE w.root=? AND w.phase='review' AND s.state='reported' ORDER BY w.step`).values(root))
    .toEqual(steps.map(step => [step]));
  expect(secretary.requestSource).toBe(owner);
  expect(calls[0].options.interrupt.aborted).toBe(false);
  calls[0].answer('DONE');
  await Bun.sleep(0);
  expect(calls).toHaveLength(count+1);
  expect(live).toHaveLength(count + Number(busy));
  expect(secretary.queue.list()).toHaveLength(0);
  expect(receipts.values()).toEqual(steps.map(step => [step,root,'reported']));
});

for (const scenario of ['steer', 'follow_up', 'verified'] as const) test(
  'HTTP MCP: учёт поручения после отчёта в активном ходе — '+scenario, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-watch-'));
    const open = () => setup(dir, undefined, undefined, undefined, [], undefined, join(dir, 'state.db'));
    let env = open();
    try {
      const {sessions, calls, db, callTool} = env;
      const secretary = sessions.get(1);
      const specialist = await sessions.create({folder:dir, parentId:1, harness:'codex', model:'test', reasoning:null});
      const owner = (text:string) => secretary.send(text, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
      owner('MAIN');
      calls[0].start();
      const root = secretary.requestSource!;
      const live:string[] = [];
      calls[0].options.onSteer!(async (text, dispatch) => {
        dispatch();
        live.push(text);
        return 'accepted';
      });
      const send = async (mode:string, message:string, index:number) => {
        const args = {id:specialist.id, message, mode, clientMessageId:crypto.randomUUID()};
        const result = await callTool(1, 'send', args);
        expect(result.isError).toBe(false);
        const step = result.data.queueId;
        calls[index].start();
        expect((await callTool(1, 'send', args)).data).toMatchObject({queueId:step,delivery:'accepted'});
        calls[index].answer('RESULT-'+index);
        await Bun.sleep(0);
        expect(live).toHaveLength(index);
        expect(live[index-1]).toContain('RESULT-'+index);
        return step;
      };
      const first = await send('follow_up', 'TASK', 1);
      const independent = scenario === 'follow_up';
      const last = independent ? await send('follow_up', 'NEW TASK', 2) : await send('steer', 'CONTINUE TASK', 2);
      calls[0].answer('DONE');
      await Bun.sleep(0);
      expect(db.query("SELECT parent,turn_id,state FROM request_steps WHERE kind='report' ORDER BY id").values())
        .toEqual([[first,root,'reported'],[last,root,'reported']]);
      const watches = () => env.db.query('SELECT task,step,root,owner,phase FROM assignment_watch ORDER BY task').values();
      const before = watches();
      if (scenario === 'verified') {
        owner('Проверено по просьбе №'+root);
        calls[3].start();
        calls[3].answer('DONE');
        await Bun.sleep(0);
        expect(db.query('SELECT verified IS NOT NULL FROM request_steps WHERE id=?').values(root)).toEqual([[1]]);
      }
      const due = Date.now()+120000;
      reconcileAssignments(sessions, Date.now());
      await Bun.sleep(0);
      expect(calls).toHaveLength(scenario === 'verified' ? 4 : 3);
      env.server.stop(true);
      db.close();
      env = open();
      env.sessions.resumePending();
      await Bun.sleep(0);
      expect(env.calls).toHaveLength(0);
      expect(watches()).toEqual(before);
      reconcileAssignments(env.sessions, due);
      reconcileAssignments(env.sessions, due);
      await Bun.sleep(0);
      if (scenario === 'verified') {
        expect(env.calls).toHaveLength(0);
        return;
      }
      expect(env.calls).toHaveLength(1);
      expect(env.calls[0].options.assignmentCheck).toBe(true);
      const checked = env.db.query('SELECT task FROM assignment_watch WHERE attempts>0 ORDER BY task').values();
      env.calls[0].start();
      env.calls[0].answer('NO_REPLY');
      await Bun.sleep(0);
      const row = (task:number, step:number) => [task,step,root,specialist.id,'review'];
      expect({before,checked}).toEqual({
        before: independent ? [row(first,first),row(last,last)] : [row(first,last)],
        checked: [[first]],
      });
    } finally {
      env.server.stop(true);
      env.db.close();
      await rm(dir, {recursive:true, force:true});
    }
  });

test('HTTP MCP: заблокированный шаг сообщает причину до финала без разрешения на повтор после рестарта', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-blocked-'));
  const open = () => setup(dir, undefined, undefined, undefined, [], undefined, join(dir, 'state.db'));
  let env = open();
  try {
    const {calls, sessions, db, callTool} = env;
    const secretary = sessions.get(1);
    secretary.send('MAIN', [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
    calls[0].start();
    const root = secretary.requestSource!;
    const live: string[] = [];
    calls[0].options.onSteer!(async (text, dispatch) => {
      dispatch();
      live.push(text);
      return 'accepted';
    });
    const child = await sessions.create({folder:dir, parentId:1, harness:'codex', model:'test', reasoning:null});
    const result = await callTool(1, 'send', {id:child.id, mode:'follow_up', message:'TASK', clientMessageId:crypto.randomUUID()});
    expect(result.isError).toBe(false);
    const step = result.data.queueId;
    const reason = 'Нет доступа, нужно подтверждение';
    calls[1].start();
    calls[1].answer(reason);
    await Bun.sleep(0);

    const blocked = () => {
      expect(env.db.query('SELECT root,step,owner,phase,attempts FROM assignment_watch WHERE task=?')
        .values(step)).toEqual([[root,step,child.id,'blocked',0]]);
      expect(canDispatch(env.db, child.id, step, step)).toBe(false);
    };
    blocked();
    const receipts = () => env.db.query("SELECT turn_id,state FROM request_steps WHERE session=1 AND kind='report' AND parent=?").values(step);
    const beforeFinal = {messages:live.slice(), receipts:receipts()};
    expect(calls[0].options.interrupt.aborted).toBe(false);
    calls[0].answer('DONE');
    await Bun.sleep(0);
    expect(calls).toHaveLength(2);
    env.server.stop(true);
    db.close();

    env = open();
    env.sessions.resumePending();
    await Bun.sleep(0);
    for (const delay of [120000, 1200000]) {
      reconcileAssignments(env.sessions, Date.now()+delay);
      await Bun.sleep(0);
      blocked();
      expect(env.calls).toHaveLength(0);
    }
    const afterRestart = receipts();
    env.sessions.get(1).send('Продолжить поручение №'+step, [], { inputFiles: [], clientMessageId: crypto.randomUUID(), ownerInput: {} });
    env.calls[0].start();
    expect(canDispatch(env.db, child.id, step, step)).toBe(true);
    env.calls[0].answer('DONE');
    await Bun.sleep(0);
    expect(beforeFinal).toEqual({messages:[expect.stringContaining(reason)], receipts:[[root,'accepted']]});
    expect(live).toEqual(beforeFinal.messages);
    expect(afterRestart).toEqual([[root,'reported']]);
  } finally {
    env.server.stop(true);
    env.db.close();
    await rm(dir, {recursive:true, force:true});
  }
});
