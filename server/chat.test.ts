import { reportNotice, workerReport } from './worker-notice.js';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { validatePage, chatPage, chatMessage, journalStart, reportText, usageLimit } from './chat';

test('события обоих harness превращаются в сообщения чата', () => {
  expect(chatMessage({ type: 'result', result: 'ответ', usage: {} })).toEqual({ kind: 'agent', text: 'ответ' });
  expect(chatMessage({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'ответ' } } })).toEqual({ kind: 'agent', text: 'ответ' });
  expect(chatMessage({ type: 'result', result: 'NO_REPLY' })).toBeNull();
  expect(chatMessage({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'final_answer', text: ' \n NO_REPLY\t' } } })).toBeNull();
  expect(chatMessage({ type: 'assistant', message: {} })).toBeNull();
  expect(chatMessage({ type: 'user', message: { content: reportText({ id: 7, harness: 'codex', folder: '/p/x' }, 'готово') } }))
    .toEqual({ kind: 'report', text: 'готово', report: { id: 7, harness: 'codex', folder: '/p/x' } });
  expect(chatMessage({ type: 'delivery_uncertain', text: 'т' })).toEqual({ kind: 'uncertain', text: 'т', images: [] });
});

test('история отдаётся страницами по видимым сообщениям', () => {
  const db = new Database(':memory:');
  db.run('CREATE TABLE events (session_id INTEGER NOT NULL, json TEXT NOT NULL, time TEXT NOT NULL)');
  for (let i = 0; i < 45; i++) {
    db.query('INSERT INTO events VALUES (1, ?, ?)').run(JSON.stringify({ type: 'user', message: { content: `message ${i}` } }), '');
    db.query('INSERT INTO events VALUES (1, ?, ?)').run(JSON.stringify({ type: 'status', status: 'idle' }), '');
  }
  const page = chatPage(db, 1);
  expect(page.hasMore).toBe(true);
  expect(page.messages.map(m => m.text)).toEqual(Array.from({ length: 20 }, (_, i) => `message ${i + 25}`));
  const older = chatPage(db, 1, page.messages[0].cursor);
  expect(older.hasMore).toBe(true);
  expect(older.messages.map(m => m.text)).toEqual(Array.from({ length: 20 }, (_, i) => `message ${i + 5}`));
  const first = chatPage(db, 1, older.messages[0].cursor);
  expect(first.hasMore).toBe(false);
  expect(first.messages.map(m => m.text)).toEqual(Array.from({ length: 5 }, (_, i) => `message ${i}`));
  expect(chatPage(db, 2)).toEqual({ messages: [], hasMore: false });
});

test('ошибки хода видны в чате и не выглядят как ответ агента', () => {
  expect(chatMessage({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' }))
    .toEqual({ kind: 'error', text: 'Claude Code не вошёл в подписку. На Host выполните: claude auth login' });
  expect(chatMessage({ type: 'result', is_error: true, result: 'другая ошибка' }))
    .toEqual({ kind: 'error', text: 'Неожиданная ошибка — попробуйте повторить. Если повторяется, загляните в журнал службы на Host.' });
  expect(chatMessage({ method: 'turn/completed', params: { turn: { error: { message: 'ошибка Codex' } } } }))
    .toEqual({ kind: 'error', text: 'Неожиданная ошибка — попробуйте повторить. Если повторяется, загляните в журнал службы на Host.' });
});

test('сырые технические ошибки показываются коротко по-русски', () => {
  const irony = [
    ['Error: Связь с машиной потеряна. Ход прерван.', 'Связь с машиной потеряна. Ход прерван.'],
    ['SQLiteError: database is locked', 'База данных временно занята — попробуйте повторить через пару секунд.'],
    ['Error: ENOENT: no such file or directory, posix_spawn setsid', 'Не удалось запустить агента: нет папки Session или программы на Host. Проверьте папку и установку, затем повторите.'],
    ['Error: SESSION_FOLDER_MISSING: нет папки /tmp/gone', 'Папка сессии отсутствует. Восстановите её по прежнему пути и повторите отправку.'],
    ['Claude Code завершился с кодом 1: Invalid API key · Please run /login', 'Claude Code не вошёл в подписку. На Host выполните: claude auth login'],
    ['Codex завершился с кодом 1: connection refused', 'Агент неожиданно завершился. Подробности — в журнале службы на Host, попробуйте повторить.'],
    ['Error: fetch failed: getaddrinfo EAI_AGAIN api.anthropic.com', 'Похоже, пропала связь с провайдером. Проверьте интернет на Host и попробуйте повторить.'],
    ['Error: spawn failed', 'Неожиданная ошибка — попробуйте повторить. Если повторяется, загляните в журнал службы на Host.'],
  ] as const;
  const raws = ['SQLiteError', 'ENOENT', 'posix_spawn', 'Invalid API key', 'connection refused', 'EAI_AGAIN', 'spawn failed', 'SESSION_FOLDER_MISSING'];
  for (const [raw, text] of irony) {
    for (const event of [
      { type: 'error', message: raw },
      { type: 'result', is_error: true, result: raw },
      { method: 'turn/completed', params: { turn: { error: { message: raw } } } },
    ]) {
      expect(chatMessage(event)).toEqual({ kind: 'error', text });
      for (const leak of raws) {
        if (!text.includes(leak)) expect((chatMessage(event) as { text: string }).text).not.toContain(leak);
      }
    }
  }
  expect(chatMessage({ type: 'error', message: 'Error: Codex не вошёл в подписку. На Host выполните: codex login --device-auth' }))
    .toEqual({ kind: 'error', text: 'Codex не вошёл в подписку. На Host выполните: codex login --device-auth' });
  expect(chatMessage({ type: 'error', message: 'Агент завершился без подтверждения сообщения' }))
    .toEqual({ kind: 'error', text: 'Агент завершился без подтверждения сообщения' });
  expect(chatMessage({ type: 'error', message: 'Antigravity CLI завершился с кодом 1: Authentication required' }))
    .toEqual({ kind: 'error', text: 'Antigravity CLI требует входа. На Host выполните: agy login' });
});

test('прерывание хода не создаёт сообщение в чате', () => {
  expect(chatMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', errors: ['[ede_diagnostic] result_type=user'] })).toBeNull();
  expect(chatMessage({ method: 'turn/completed', params: { turn: { status: 'interrupted', error: null } } })).toBeNull();
  expect(chatMessage({ method: 'turn/completed', params: { turn: { status: 'interrupted', error: { message: 'interrupted' } } } })).toBeNull();
});

test('Claude: вызов инструмента становится шагом', () => {
  expect(chatMessage({type:'assistant', message:{content:[{type:'tool_use', name:'Bash', input:{command:'bun test'}}]}})).toMatchObject({kind:'step', tool:'Bash'});
});
test('Claude: скрытое рассуждение не передаётся в чат', () => {
  expect(chatMessage({type:'assistant', message:{content:[{type:'thinking', thinking:'Проверю тесты'}]}})).toBeNull();
});
test('Codex: команда становится шагом', () => {
  expect(chatMessage({method:'item/started', params:{item:{type:'commandExecution', command:'bun test'}}})).toMatchObject({kind:'step', tool:'Bash'});
});
test('Codex: скрытое рассуждение не передаётся в чат', () => {
  expect(chatMessage({method:'item/completed', params:{item:{type:'reasoning', summary:['Первое', 'Второе']}}})).toBeNull();
});

test('начало ответа передаётся без текста', () => {
  expect(chatMessage({type:'assistant', message:{content:[{type:'text', text:'секрет'}]}})).toEqual({kind:'writing'});
  expect(chatMessage({method:'item/started', params:{item:{type:'agentMessage'}}})).toEqual({kind:'writing'});
});

test('завершённое сжатие обоих harness сохраняется в истории', () => {
  const time = '2026-11-26T12:00:00.000Z';
  const claude = {type: 'system', subtype: 'compact_boundary', compact_metadata: {trigger: 'manual', pre_tokens: 27445, post_tokens: 1192}};
  const codex = {method: 'item/completed', params: {item: {type: 'contextCompaction', id: '1', contentTokenCount: null}}};
  expect(chatMessage(claude, time)).toEqual({kind: 'compaction', time, beforeTokens: 27445, afterTokens: 1192});
  expect(chatMessage(codex, time)).toEqual({kind: 'compaction', time});
  expect(chatMessage({...codex, method: 'item/started'}, time)).toBeNull();
  expect(chatMessage({type: 'system', subtype: 'compact_boundary', compact_metadata: {pre_tokens: -1, post_tokens: Infinity}}, time)).toEqual({kind: 'compaction', time});
  const db = new Database(':memory:');
  db.run('CREATE TABLE events (session_id INTEGER, json TEXT, time TEXT)');
  for (const event of [claude, codex]) db.query('INSERT INTO events VALUES (1, ?, ?)').run(JSON.stringify(event), time);
  expect(chatPage(db, 1).messages.map(({cursor, ...message}) => message)).toEqual([
    {kind:'compaction', time, beforeTokens:27445, afterTokens:1192},
    {kind:'compaction', time},
  ]);
});

test('распознаёт лимит Claude Code и Codex, но не обычные ошибки', () => {
  const reset = new Date(2030, 0, 2, 15, 30).getTime();
  const now = new Date(2030, 0, 2, 10).getTime();
  expect(usageLimit({type:'result', is_error:true, result:'Usage limit reached, resets at 3:30 PM', emittedAtMs:now})).toEqual({resetsAt:reset});
  expect(usageLimit({method:'turn/completed', params:{turn:{error:{codexErrorInfo:'usageLimitExceeded', resetsAt:reset / 1000}}}})).toEqual({resetsAt:reset});
  expect(usageLimit({method:'error', emittedAtMs:now, params:{willRetry:false, error:{codexErrorInfo:'usageLimitExceeded', message:'try again at 3:30 PM.'}}})).toEqual({resetsAt:reset});
  expect(usageLimit({method:'error', params:{willRetry:true, error:{codexErrorInfo:'usageLimitExceeded'}}})).toBeNull();
  expect(usageLimit({type:'result', is_error:true, result:'authentication failed'})).toBeNull();
  expect(usageLimit({type:'result', is_error:false, result:'usage limit'})).toBeNull();
});

const opencodeUpdate = (update: object) => ({ method: 'session/update', params: { sessionId: 'ses_1', update } });

test('OpenCode и Agy: итог хода становится ответом, отмена — ничем', () => {
  for (const type of ['opencode_result', 'agy_result']) {
    expect(chatMessage({ type, text: 'ответ', stopReason: 'end_turn', usage: {} })).toEqual({ kind: 'agent', text: 'ответ' });
    expect(chatMessage({ type, text: 'NO_REPLY', stopReason: 'end_turn', usage: {} })).toBeNull();
    expect(chatMessage({ type, text: 'частично', stopReason: 'cancelled', usage: {} })).toBeNull();
  }
});

test('OpenCode: чанки и вызовы инструментов становятся сообщениями чата', () => {
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'прив' } }))).toEqual({ kind: 'writing' });
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'проверю тесты' } }))).toBeNull();
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'shell', kind: 'execute', title: 'shell', status: 'pending', rawInput: { command: 'bun test' } })))
    .toMatchObject({ kind: 'step', tool: 'shell' });
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'read', kind: 'read', title: 'read', status: 'pending', rawInput: { path: 'note.txt' } })))
    .toMatchObject({ kind: 'step', tool: 'read' });
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }))).toMatchObject({kind:'stepResult', calls:[{status:'ok'}]});
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'usage_update', used: 1, size: 2 }))).toBeNull();
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'available_commands_update', availableCommands: [] }))).toBeNull();
});

test('OpenCode: сжатие видно и через обновление, и через маркер', () => {
  const time = '2026-11-27T12:00:00.000Z';
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'compaction_update', status: 'completed' }), time)).toEqual({ kind: 'compaction', time });
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'compaction_update', status: 'started' }), time)).toBeNull();
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'session_info_update', _meta: { 'opencode/compaction': { status: 'failed' } } }), time)).toEqual({ kind: 'compaction', time });
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'session_info_update', _meta: { 'opencode/compaction': { status: 'started' } } }), time)).toBeNull();
});

test('OpenCode: промежуточный повтор не означает исчерпания подписки', () => {
  const retry = (type: string) => opencodeUpdate({ sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': { attempt: 1, nextRetryAt: '2026-11-27T12:00:05.000Z', error: { type, message: 'slow down' } } } });
  expect(usageLimit(retry('provider.rate-limit'))).toBeNull();
  expect(chatMessage(retry('provider.rate-limit'))).toBeNull();
  expect(usageLimit(retry('provider.auth'))).toBeNull();
});

// Реальная ошибка Worker: OpenCode отклоняет session/prompt JSON-RPC ошибкой, адаптер делает её сообщением события error.
const quotaPayload = (message = 'Internal error: OpenCode Go usage limit reached (5-hour, resets in 1h 7m). To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/console/') =>
  JSON.stringify({ code: -32603, message, data: { service: 'session', errorName: 'provider.quota' } });
const quotaEvent = (emittedAtMs?: number) => ({ type: 'error', message: `Error: ${quotaPayload()}`, ...(emittedAtMs !== undefined ? { emittedAtMs } : {}) });

test('OpenCode: квота provider.quota — это лимит со временем сброса, auth и прочие ошибки — нет', () => {
  const now = new Date(2026, 11, 1, 12, 0).getTime();
  expect(usageLimit(quotaEvent(now))).toEqual({ resetsAt: now + 67 * 60_000 });
  expect(chatMessage(quotaEvent(now))).toBeNull();
  expect(chatMessage({ type: 'usage_limit', resetsAt: now + 67 * 60_000 }).text).toContain('Упёрся в лимит подписки, сброс в');
  expect(usageLimit({ type: 'error', message: `Error: ${JSON.stringify({ code: -32603, message: 'Internal error: OpenCode Go not logged in', data: { service: 'session', errorName: 'provider.auth' } })}` })).toBeNull();
  expect(usageLimit({ type: 'error', message: 'Internal error: OpenCode Go usage limit reached (5-hour, resets in 1h 7m)' })).toBeNull();
  expect(usageLimit({ type: 'error', message: `Error: ${quotaPayload('Internal error: OpenCode Go usage limit reached (5-hour).')}` })).toEqual({});
});

test('OpenCode: обновления дочерних сессий показываются как обычные шаги', () => {
  const child = { 'opencode/child-session': { id: 'ses_child', parentID: 'ses_1', depth: 1, title: 'Explore' } };
  expect(chatMessage(opencodeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'ses_child:call_1', name: 'read', kind: 'read', title: 'Explore the codebase: src/app.ts', status: 'pending', rawInput: { path: 'src/app.ts' }, _meta: child })))
    .toMatchObject({ kind: 'step', tool: 'read' });
});

test('текстовый поток ACP не создаёт карточек приложения', () => {
  for (const text of ['начало', null]) expect(chatMessage({ type: 'agent_preview', text })).toBeNull();
});

test('agent_preview сохраняет формат временной ссылки и показывает данные приложения', () => {
  const link = { url: 'https://preview.example.com/a/', expires_at: '2026-12-17T00:00:00Z' };
  const app = { ...link, id: 'a', name: 'Календарь', pinned: false };
  for (const preview of [link, app, { ...app, pinned: true, expires_at: null }]) {
    expect(chatMessage({ type: 'agent_preview', ...preview, path: '/private' }))
      .toStrictEqual({ kind: 'agent', text: '', preview });
  }
});

test('один блок Claude с рассуждением и вызовом оставляет только безопасный шаг', () => {
  const content = [{type:'thinking', thinking:'приватно'}, {type:'tool_use', name:'mcp__secretary__send', input:{name:'приватно'}}];
  expect(chatMessage({type:'assistant', message:{content}})).toMatchObject({kind:'step', tool:'mcp__secretary__send'});
  expect(chatMessage(opencodeUpdate({sessionUpdate:'tool_call', name:'privateName', rawInput:{command:'private'}})))
    .toMatchObject({kind:'step', tool:'tool'});
});

test('live projection and historical replay use the same safe call keys, role and timestamps', () => {
  const db = new Database(':memory:');
  db.run('CREATE TABLE events (session_id INTEGER, json TEXT, time TEXT)');
  const time = '2026-01-02T03:04:05.000Z';
  const base = {type:'mcpToolCall', server:'secretary', tool:'send', id:'PRIVATE_CALL', arguments:{message:'PRIVATE_TEXT', id:55}};
  const events = [
    {method:'item/started',params:{item:{...base,status:'inProgress'}}},
    {method:'item/completed',params:{item:{...base,status:'completed',durationMs:37,result:{content:[{type:'text',text:'PRIVATE_RESULT'}]}}}},
  ];
  for (const id of [1,2]) {
    const live = events.map(event => chatMessage(event, time, id));
    for (const event of events) db.query('INSERT INTO events VALUES (?,?,?)').run(id, JSON.stringify(event), time);
    const history = chatPage(db,id).messages.map(({cursor,...message})=>message);
    expect(history).toEqual(live);
    expect(JSON.stringify(live)).not.toContain('PRIVATE');
    expect(live[0]).toMatchObject({kind:'step',time:Date.parse(time),calls:[{action:id===1?'delegate':'worker'}]});
    expect(live[1]).toMatchObject({kind:'stepResult',calls:[{status:'ok'}]});
    if (live[0]?.kind !== 'step' || live[1]?.kind !== 'stepResult') throw Error('missing call');
    expect(live[0].calls[0].id).toMatch(/^[a-f0-9]{16}$/);
    expect(live[1].calls[0].id).toBe(live[0].calls[0].id);
  }
  db.close();
});

test('Codex public summary is distinct from hidden reasoning and internal replies', () => {
  const item = {type:'reasoning',summary:['**Проверяю состояние очереди**\nPRIVATE'],content:['PRIVATE']};
  const event = {method:'item/completed',params:{item}};
  expect(chatMessage(event)).toEqual({kind:'progress',source:'codex',text:'Проверяю состояние очереди'});
  for (const summary of [[],[' '],['PRIVATE'],['Проверяю данные PRIVATE'],['/private/path']]) {
    expect(chatMessage({...event,params:{item:{...item,summary}}})).toBeNull();
  }
  for (const method of ['item/reasoning/textDelta','item/reasoning/summaryTextDelta']) {
    expect(chatMessage({method,params:{delta:'PRIVATE'}})).toBeNull();
  }
  const update = {method:'item/completed',params:{item:{type:'agentMessage',phase:'commentary',text:'Проверяю очередь'}}};
  expect(chatMessage(update)).toEqual({kind:'agent',progress:true,text:'Проверяю очередь'});
  expect(chatMessage({...update,internalAnswer:true})).toBeNull();
});

test('Claude and both ACP adapters expose writing and one result, never thought chunks', () => {
  for (const resultType of ['opencode_result','agy_result']) {
    const update = (sessionUpdate:string) => ({method:'session/update',params:{update:{sessionUpdate,content:{type:'text',text:'PRIVATE'}}}});
    expect(chatMessage(update('agent_thought_chunk'))).toBeNull();
    expect(chatMessage(update('agent_message_chunk'))).toEqual({kind:'writing'});
    expect(chatMessage({type:resultType,stopReason:'end_turn',text:'Ответ'})).toEqual({kind:'agent',text:'Ответ'});
  }
  expect(chatMessage({type:'assistant',message:{content:[{type:'thinking',thinking:'PRIVATE'},{type:'text',text:'PRIVATE'}]}})).toEqual({kind:'writing'});
  expect(chatMessage({type:'result',result:'Ответ'})).toEqual({kind:'agent',text:'Ответ'});
});

test('история отличает скрытое продолжение от исходного хода даже после idle', () => {
  const db = new Database(':memory:');
  db.run('CREATE TABLE events (session_id INTEGER, json TEXT, time TEXT)');
  const step = {method:'item/started',params:{item:{type:'commandExecution',id:'cmd'}}};
  const running = {type:'status',status:'running'};
  for (const event of [running,step,{type:'owner_reply',text:'Проверяю'},step,
      {type:'status',status:'interrupted'},running,{type:'error',message:'Проверка'},step,{type:'status',status:'idle'}]) {
    db.run("INSERT INTO events VALUES(1,?,'')", [JSON.stringify(event)]);
  }
  expect(chatPage(db,1).messages.filter(m=>m.kind==='step').map(m=>m.journalSince)).toEqual([1,1,6]);
  expect(chatPage(db,1).messages.find(m=>m.kind==='error')).toMatchObject({journalSince:6});
  db.run("INSERT INTO events VALUES(1,?,'')", [JSON.stringify({type:'usage_limit', resetsAt:1234567890000})]);
  const limit = chatPage(db,1).messages.at(-1);
  expect(limit).toMatchObject({kind:'error', journalSince:6});
  expect(journalStart(db, 1, 10, undefined)).toBe(limit?.kind === 'error' && limit.journalSince);
  expect(chatPage(db,1,4).messages[0]).toMatchObject({kind:'step',journalSince:1});
  db.close();
});

test('ресурсная остановка в чате сохраняет доставку и объясняет следующий шаг без технических деталей', () => {
  for (const phase of ['START','RUN']) {
    for (const code of ['MEMORY_RESERVE','TASK_RESERVE','ISOLATION','OOM','ENOMEM','ENOSPC','EDQUOT','EMFILE','ENFILE']) {
      const m = chatMessage({type:'error',message:'WORKER_RESOURCE_'+phase+'_'+code,clientMessageIds:['abc']});
      expect(m).toMatchObject({kind:'error',resourceNotice:true,clientMessageIds:['abc']});
      if (m?.kind !== 'error') throw Error('missing notice');
      expect(m.text).toStartWith(phase === 'START' ? 'Не удалось начать работу.' : 'Работа остановилась.');
      expect(m.text).not.toMatch(/ошибка|worker|[A-Z_0-9]|ядро|лимит/i);
      expect(m.text).toContain('Можно');
      const report = workerReport(code,phase === 'RUN');
      expect(reportNotice(report)).toBe(m.text);
      expect(reportNotice(workerReport(code,phase === 'RUN','Specialist'))).toBe(m.text);
      expect(reportNotice(report+' другое сообщение')).toBeUndefined();
    }
  }
  const ordinary = chatMessage({type:'error',message:'WORKER_RESOURCE_RUN_ENOMEM private'});
  expect(ordinary).not.toHaveProperty('resourceNotice');
  expect(JSON.stringify(ordinary)).not.toContain('private');
});

test('history validation covers changed content even when the last cursor does not move', () => {
  const page = {messages:[{kind:'user' as const, text:'а'.repeat(1500), cursor:1}],hasMore:false};
  const first = validatePage(page, '');
  if (!('version' in first)) throw Error('missing version');
  expect(validatePage(page, first.version)).toEqual({version:first.version, unchanged:true});
  page.messages[0].text += 'б';
  expect(validatePage(page, first.version)).toMatchObject(page);
  expect(validatePage(page, undefined)).toEqual(page);
});

test('only an exact overlapping suffix can replace a full history window', () => {
  const page = (...ids:number[]) => ({messages:ids.map(cursor => ({cursor,kind:'user' as const,text:'x'.repeat(1100)})),hasMore:true});
  const first = validatePage(page(1,4,8), '', 9);
  if (!('version' in first)) throw Error('missing version');
  const next = page(4,8,11);
  expect(validatePage(next, first.version, 9)).toMatchObject({base:first.version,keep:2,messages:[next.messages[2]]});
  expect(validatePage(next, first.version, 10)).toMatchObject(next);
  expect(validatePage(next, 'missing', 9)).toMatchObject(next);
  expect(validatePage(page(11,12), first.version, 9)).toMatchObject(page(11,12));
  next.messages[1].text += '!';
  expect(validatePage(next, first.version, 9)).toMatchObject(next);
});

test('oversized history stays outside the cross-thread cache', () => {
  const page = {messages:[{kind:'user' as const, text:'x'.repeat(1024 * 1024), cursor:9}], hasMore:false};
  expect(validatePage(page, '', 5)).toBe(page);
});

test('only the poster travels to chat, without dropping agent frames or unrelated images', () => {
  const db = new Database(':memory:');
  const frames = [0,2,4].map(time=>({originalId:'clip',video:{seconds:6,time},type:'image/webp',data:'AA=='}));
  const photo = {type:'image/jpeg',data:'AA=='};
  const event = {type:'user',images:[...frames,photo], message:{content:'video'}};
  expect(chatMessage(event,'',1,db)).toMatchObject({images:[frames[0],photo]});
  expect(chatMessage(event)).toMatchObject({images:[...frames,photo]});
  db.close();
});

test('устаревшая неопределённость сверяется за пределами страницы и только в своём чате', () => {
  const db = new Database(':memory:');
  db.run('CREATE TABLE events(session_id INTEGER,json TEXT,time TEXT)');
  db.run('CREATE TABLE message_receipts(session_id INTEGER,id TEXT,pending_id INTEGER,digest TEXT)');
  const add=(id:number,event:object)=>db.run('INSERT INTO events VALUES(?,?,?)',[id,JSON.stringify(event),'']);
  const clientMessageId=crypto.randomUUID();
  const uncertain={type:'delivery_uncertain',clientMessageId,text:'пример',queueId:1};
  const accepted={type:'user',clientMessageId,message:{content:'пример'},queueId:1};
  add(1,uncertain);
  add(2,accepted);
  db.run("INSERT INTO message_receipts VALUES(1,?,1,'test')",[clientMessageId]);
  expect(chatPage(db,1).messages[0]).toMatchObject({kind:'uncertain',hostReceived:true});
  for(let i=0;i<24;i++) add(1,{type:'owner_reply',text:'ответ'});
  add(1,accepted);
  expect(chatPage(db,1,2).messages).toHaveLength(0);
  expect(chatPage(db,1,undefined,undefined,false,[1,2]).deliveryUpdates).toEqual([{clientMessageId,cursor:1,superseded:true}]);
  add(1,{type:'delivery_uncertain',text:'пример'});
  expect(chatPage(db,1).messages.at(-1)).toMatchObject({kind:'uncertain'});
  expect(db.query('SELECT count(*) n FROM events').get()).toEqual({n:28});
  db.close();
});
