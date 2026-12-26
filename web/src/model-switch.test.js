import { expect, test } from 'bun:test';
import { decisionLocks, offerKey, applySwitchReply, chatOffers, switchAgents, chooseCandidate, switchDecisions, switchDraft } from './model-switch.js';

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
  expect(chatOffers(sessions, 1)).toEqual([root, child]);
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
  decisions.sync();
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
    decisions.sync();
    await expect(decisions.send(2, offer, 'continue')).rejects.toThrow();
    expect(sent.at(-1).decision).toBe('continue');
  });
}
