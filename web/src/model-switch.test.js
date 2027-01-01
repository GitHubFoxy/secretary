import { expect, test } from 'bun:test';
import { withReserve, providerGroups, switchEditor, decisionLocks, offerKey, applySwitchReply, chatOffers, switchAgents, chooseCandidate, switchDecisions, switchDraft } from './model-switch.js';

test('автоматическая смена и оба разрешения требуют явного выбора', () => {
  expect(switchDraft()).toEqual({mode:'ask', candidateId:null, reserve:null, allowContext:false, equivalent:false});
  const settings = {mode:'auto', candidateId:'a', reserve:5, allowContext:true, equivalent:true};
  expect(chooseCandidate(settings, 'b')).toEqual({mode:'auto', candidateId:'b', reserve:null, allowContext:false, equivalent:false});
});

const offer = {queueId:42, version:3, state:'ask'};
const child = {id:2, parent_id:1, switchOffer:offer};

test('в чате Secretary видны предложения дочерних агентов, в дочернем только своё', () => {
  const root = {id:1, internal:true, switchOffer:offer};
  const sessions = [root, child, {...child, id:5, internal:true}, {id:3, parent_id:1, switchOffer:null}, {id:4, switchOffer:offer}];
  expect(switchAgents([{id:1}, child])).toEqual([child]);
  expect(chatOffers(sessions, 1)).toEqual([child]);
  expect(chatOffers(sessions, 2)).toEqual([child]);
  expect(chatOffers(sessions, 3)).toEqual([]);
});

test('повтор решения сохраняет UUID только для той же операции, версии, агента и выбора', () => {
  const command = switchDecisions();
  const first = command(2, offer, 'continue');
  expect(first).toEqual({type:'switchDecision', id:2, queueId:42, version:3, decision:'continue',
    clientMessageId:expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)});
  expect(command(2, {...offer}, 'continue')).toEqual(first);
  for (const other of [command(1, offer, 'continue'), command(2, offer, 'wait'),
    command(2, {...offer, version:4}, 'continue'), command(2, {...offer, queueId:43}, 'continue')]) {
    expect(other.clientMessageId).not.toBe(first.clientMessageId);
  }
});

test('запоздалый ответ не восстанавливает снятое предложение и не затирает новую версию', () => {
  const command = switchDecisions()(2, offer, 'wait');
  const reply = {id:2, switchOffer:{...offer, state:'waiting', version:4}};
  expect(applySwitchReply([child], command, reply)[0].switchOffer).toEqual(reply.switchOffer);
  for (const switchOffer of [null, {...offer, version:5}, {...offer, queueId:50}]) {
    const sessions = [{...child, switchOffer}];
    expect(applySwitchReply(sessions, command, reply)).toEqual(sessions);
  }
});

test('удалённые, скрытые и отсоединённые исполнители не участвуют в смене модели', () => {
  expect(switchAgents([child, {id:3, node_id:42}, {id:4, hidden:true}, {id:5, orphaned_worker:true}])).toEqual([child]);
});

test('оба чата блокируют конкурирующие решения до ответа, другие версии независимы', async () => {
  const pending = Promise.withResolvers();
  const sent = [];
  let locks;
  const decisions = decisionLocks(command => {
    sent.push(command);
    return pending.promise;
  }, value => locks = value);
  const first = decisions.send(2, offer, 'continue');
  expect(locks.get(offerKey(2, {...offer})).pending).toBe(true);
  decisions.sync([]);
  await decisions.send(2, {...offer}, 'wait');
  await decisions.send(2, offer, 'continue');
  const next = decisions.send(2, {...offer, version:4}, 'wait');
  expect(sent.map(c => c.version)).toEqual([3, 4]);
  pending.resolve();
  await Promise.all([first, next]);
  expect(locks.size).toBe(0);
});

for (const failure of [{uncertain:true}, {disconnected:true, dispatched:true}]) {
  test('неподтверждённое решение допускает только повтор с тем же UUID ' + JSON.stringify(failure), async () => {
    const sent = [];
    const decisions = decisionLocks(async command => {
      sent.push(command);
      throw Object.assign(new Error('нет ответа'), failure);
    }, () => {});
    await expect(decisions.send(2, offer, 'wait')).rejects.toThrow();
    await decisions.send(2, offer, 'continue');
    await expect(decisions.send(2, offer, 'wait')).rejects.toThrow();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    decisions.sync([{id:2, switchOffer:{...offer}}, {id:3, switchOffer:null}]);
    await decisions.send(2, offer, 'continue');
    expect(sent).toHaveLength(2);
    const fresh = {...offer, version:4};
    decisions.sync([{id:2, switchOffer:fresh}]);
    await expect(decisions.send(2, fresh, 'continue')).rejects.toThrow();
    expect(sent.at(-1).decision).toBe('continue');
  });
}

test('отмена в родительском чате адресована очереди исполнителя и блокирует выбор', async () => {
  const request = Promise.withResolvers();
  const sent = [];
  const locks = decisionLocks(cmd => { sent.push(cmd); return request.promise; }, () => {});
  const cancel = locks.send(2, offer, 'cancel');
  await locks.send(2, offer, 'continue');
  expect(sent).toEqual([{type:'cancelQueued', id:2, messageId:42}]);
  request.resolve();
  await cancel;
});

const sources = [
  {sourceId:'one', harness:'opencode', model:'alpha/group/a'},
  {sourceId:'two', harness:'opencode', model:'beta/group/a'},
  {sourceId:'three', harness:'opencode', model:'alpha/b'},
  {sourceId:'four', harness:'codex', model:'alpha/group/a'},
];
const reply = sourceId => ({sourceId, revision:7, settings:switchDraft(), candidates:[]});

test('провайдер OpenCode задаёт первый сегмент, остальные сегменты остаются в имени', () => {
  const groups = providerGroups([...sources, {...sources[0]}]);
  expect(groups.map(g => g.models.map(m => m.name))).toEqual([['group/a','b'], ['group/a'], ['alpha/group/a']]);
  expect(groups[0].title).toContain('alpha');
  expect(groups[1].title).toContain('beta');
  const [backup] = providerGroups(['high','low'].map(reasoning => ({
    harness:'opencode', model:'alpha/group/a', reasoning, id:reasoning
  })));
  expect(backup.models.map(m => m.reasoning)).toEqual(['high','low']);
});

test('из чата открывается правило точной пары без id агента и reasoning основной модели', async () => {
  const calls = [];
  let state, saved = false;
  const editor = switchEditor(async command => {
    calls.push(command);
    return command.type === 'switchSources' ? {sources} : reply(command.sourceId);
  }, value => state = value, () => saved = true);
  await editor.connect({id:42, harness:'opencode', model:'beta/group/a', reasoning:'low'});
  await editor.save(state.settings);
  expect(calls).toEqual([{type:'switchSources'}, {type:'switchSettings', sourceId:'two'},
    {type:'saveSwitchSettings', sourceId:'two', revision:7, settings:switchDraft()}]);
  expect(saved).toBe(true);
});

test('нет автоматического выбора чужого правила и запроса с неизвестным sourceId', async () => {
  const calls = [];
  let state;
  const editor = switchEditor(async command => { calls.push(command); return {sources}; }, value => state = value);
  await editor.connect({harness:'codex', model:'beta/group/a'});
  expect(state.error).toBeTruthy();
  await editor.select('invalid');
  await editor.save(switchDraft());
  expect(calls).toEqual([{type:'switchSources'}]);
});

test('смена пары удаляет черновик с согласиями и игнорирует запоздалый ответ', async () => {
  const late = Promise.withResolvers();
  let state;
  const editor = switchEditor(async ({sourceId}) => {
    if (!sourceId) return {sources};
    return sourceId === 'two' ? late.promise : reply(sourceId);
  }, value => state = value);
  await editor.connect();
  await editor.select('one');
  state.settings.allowContext = state.settings.equivalent = true;
  const old = editor.select('two');
  expect(state.settings).toBeNull();
  await editor.select('three');
  late.resolve({...reply('two'), settings:switchDraft({allowContext:true})});
  await old;
  expect(state.source.sourceId).toBe('three');
  expect(state.settings).toEqual(switchDraft());
});

test('после реконнекта перечитываются каталог и правило, старое сохранение не закрывает форму', async () => {
  const saving = Promise.withResolvers();
  let state, saved = false, loads = 0;
  const calls = [];
  const editor = switchEditor(async command => {
    calls.push(command);
    if (command.type === 'switchSources') return {sources:[{...sources[0], sourceId:String(++loads)}]};
    if (command.type === 'saveSwitchSettings') return saving.promise;
    return reply(command.sourceId);
  }, value => state = value, () => saved = true);
  await editor.connect(sources[0]);
  const draft = state.settings;
  const old = editor.save(draft);
  editor.disconnect();
  const fresh = editor.connect(sources[0]);
  expect(state.settings).toBeNull();
  await editor.save(draft);
  await fresh;
  saving.resolve(reply('1'));
  await old;
  expect(calls.map(c => c.type)).toEqual(['switchSources','switchSettings','saveSwitchSettings','switchSources','switchSettings']);
  expect(state.source.sourceId).toBe('2');
  expect(saved).toBe(false);
});

test('ошибка каталога или ответ для другой пары не разрешают сохранение', async () => {
  let state, requests = 0;
  const editor = switchEditor(async ({type}) => {
    if (++requests === 1) throw Error('нет связи');
    return type === 'switchSources' ? {sources} : reply('two');
  }, value => state = value);
  await editor.connect(sources[0]);
  expect(state.error).toBe('нет связи');
  await editor.connect(sources[0]);
  expect(state.error).toBeTruthy();
  await editor.save(switchDraft());
  expect(requests).toBe(3);
});

test('снижение резерва пересчитывает доступность по остатку без нового запроса',()=>{
  const candidate={available:false,maxReserve:7};
  expect(withReserve(candidate,10).available).toBe(false);
  expect(withReserve(candidate,5).available).toBe(true);
  expect(withReserve({available:false},5).available).toBe(false);
});

test('чистый основной чат сохраняет выбор специалиста без статусов очереди', () => {
  const sessions = [child, ...['waiting','switching','blocked'].map((state,i) =>
    ({...child,id:3+i,switchOffer:{...offer,state}})), {...child,id:6,hidden:true}];
  expect(chatOffers(sessions,1,true)).toEqual([child]);
  expect(chatOffers(sessions,1)).toHaveLength(4);
  expect(chatOffers(sessions,3,true)).toEqual([]);
});
