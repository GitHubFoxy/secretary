import {test, expect} from 'bun:test';
import {receipt, replyReceipts} from './receipts.js';

test('сохранение и постановка в очередь не подтверждают принятие агентом', () => {
  for (const message of [{kind:'user', cursor:8, acceptedAt:null}, {kind:'preparing', acknowledged:true}]) {
    const status = receipt({...message, seenAt:3500});
    expect(status.confirmed).toBe(false);
    expect(status.label).toContain('Сохранено на Host');
    expect(status.at).toBeNull();
  }
  expect(receipt({kind:'user', timeMs:1000, acceptedAt:3000})).toMatchObject({
    label:'Агент принял сообщение', time:1000, at:3000, confirmed:true
  });
});

test('без отметки просмотра не подставляется время доставки', () => {
  expect(receipt({kind:'agent', timeMs:500, acceptedAt:1000, seenAt:null})).toMatchObject({
    confirmed:false, at:null, time:500
  });
  expect(receipt({kind:'agent', seenAt:700})).toMatchObject({confirmed:true, at:700});
});

test('опередившая историю отметка применяется к точному ответу до смены Host', () => {
  const marks = replyReceipts();
  const reply = {kind:'agent',cursor:8,seenAt:null};
  marks.record(3,8,900);
  expect(marks.apply(3,reply).seenAt).toBe(900);
  expect(marks.apply(1,reply).seenAt).toBeNull();
  expect(marks.apply(3,{...reply,cursor:9}).seenAt).toBeNull();
  expect(marks.apply(3,{...reply,kind:'user'}).seenAt).toBeNull();
  expect(marks.apply(3,{...reply,kind:'error'}).seenAt).toBeNull();
  expect(marks.apply(3,{...reply,seenAt:800}).seenAt).toBe(800);
  marks.clear();
  expect(marks.apply(3,reply)).toBe(reply);
});

test('время события, сохранения и принятия различаются', () => {
  expect(receipt({kind:'user',timeMs:20,savedAt:10,acceptedAt:30})).toMatchObject({time:20,savedAt:10,at:30});
  expect(receipt({kind:'user',receivedAt:10})).toMatchObject({time:10,savedAt:10,at:null,confirmed:false});
  expect(receipt({kind:'user',timeMs:null,savedAt:null,acceptedAt:null})).toMatchObject({time:null,savedAt:null,at:null});
});
