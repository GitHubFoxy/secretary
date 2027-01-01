import {test, expect} from 'bun:test';
import {realtimeTransport} from './realtime-transport.js';

test('closed and replaced calls cannot send or receive audio', async () => {
  let call = {id:1,callId:'a',ready:Promise.resolve(true)};
  const commands = [], events = [];
  const rt = realtimeTransport(async command => { commands.push(command); }, () => call);
  await rt.start('model','voice', event => events.push(event));
  const {streamId} = commands[0];
  rt.event({streamId, callId:'b',kind:'audio'});
  rt.event({streamId, callId:'a',kind:'audio'});
  await rt.audio('AQI=');
  await rt.commit();
  await rt.cancel(80);
  await rt.stop();
  rt.event({streamId, callId:'a',kind:'done'});
  await rt.audio('ignored');
  expect(events).toEqual([{streamId, callId:'a',kind:'audio'}]);
  expect(commands.every(c => c.streamId === streamId)).toBeTrue();
  expect(commands.map(c => c.type)).toEqual(['realtimeStart','realtimeAudio','realtimeCommit','realtimeCancel','realtimeStop']);
  const start = rt.start('model','voice', () => {});
  call = {...call,callId:'b'};
  await expect(start).rejects.toThrow();
  expect(commands).toHaveLength(5);
});

test('restarting within a call fences in-flight events before the new handshake completes', async () => {
  const call = {id:1, callId:'a', ready:Promise.resolve(true)};
  const commands = [], received = [];
  const rt = realtimeTransport(async command => { commands.push(command); }, () => call);
  await rt.start('model', 'voice', () => {});
  const restart = rt.start('model', 'voice', event => received.push(event.kind));
  await Promise.resolve();
  const [first, stop, second] = commands;
  for (const kind of ['audio','done','error']) rt.event({...first, kind});
  rt.event({callId:'a', kind:'error'});
  rt.event({...second, kind:'ready'});
  await restart;
  expect(received).toEqual(['ready']);
  expect(stop.streamId).toBe(first.streamId);
  expect(second.streamId).toMatch(/^[0-9a-f-]{36}$/);
  expect(second.streamId).not.toBe(first.streamId);
});

test('подтверждение и отмена старой реплики не уходят в новый поток', async () => {
  const call = {id:1, callId:'a', ready:Promise.resolve(true)};
  const commands = [];
  const rt = realtimeTransport(async command => { commands.push(command); }, () => call);
  const old = () => {};
  await rt.start('model', 'voice', old);
  await rt.commit('first');
  await rt.start('model', 'voice', () => {});
  await rt.commit('second');
  const {streamId} = commands.at(-1);
  commands.length = 0;
  await rt.played('first');
  await rt.cancel(30, 'first');
  await rt.stop(old);
  await rt.played('second');
  expect(commands).toEqual([{type:'realtimePlayed', id:1, callId:'a', streamId, turnId:'second'}]);
});

test('после закрытия со стороны Host клиент не отменяет завершённый поток', async () => {
  const call = {id:1, callId:'a', ready:Promise.resolve(true)};
  const commands = [], received = [];
  const rt = realtimeTransport(async command => { commands.push(command); }, () => call);
  await rt.start('model', 'voice', event => {
    received.push(event.kind);
    rt.cancel(0, 'turn');
    rt.stop();
  });
  await rt.commit('turn');
  rt.event({...commands[0], kind:'error', closed:true});
  rt.event({...commands[0], kind:'audio'});
  expect(received).toEqual(['error']);
  expect(commands.map(c => c.type)).toEqual(['realtimeStart', 'realtimeCommit']);
});

test('отклонённый answer не меняет адресата квитанции воспроизведения', async () => {
  const call = {id:1,callId:'a',ready:Promise.resolve(true)};
  const commands = [];
  const rt = realtimeTransport(async cmd=>{commands.push(cmd)},()=>call);
  await rt.start({mode:'cascade'},'voice',()=>false);
  await rt.audio('AQI=', 'current');
  expect(commands.at(-1)).toMatchObject({type:'realtimeAudio',turnId:'current'});
  await rt.commit('current');
  rt.event({callId:'a',streamId:commands.at(-1).streamId,kind:'answer',turnId:'old'});
  expect(commands.at(-1)).toMatchObject({type:'realtimeCancel',turnId:'old',playedMs:0});
  await rt.played('current');
  expect(commands.at(-1)).toMatchObject({type:'realtimePlayed',turnId:'current'});
});

test('voiceAccount sends the revision only with explicit actions and never starts audio', async () => {
  const calls = [];
  const rt = realtimeTransport((command, timeout) => calls.push([JSON.parse(JSON.stringify(command)), timeout]));
  rt.voiceAccount('link',undefined,'saved','livekit');
  rt.voiceAccount('connect','example','v','livekit','fixture');
  rt.voiceAccount('status',undefined,undefined,'groq');
  rt.voiceAccount();
  rt.voiceAccount('connect', 'synthetic', 'a');
  rt.voiceAccount('refresh', undefined, 'b');
  rt.voiceAccount('disconnect', undefined, 'c');
  expect(calls).toEqual([
    [{type:'voiceAccount', id:1, provider:'livekit', action:'link', revision:'saved'}, 15000],
    [{type:'voiceAccount', id:1, provider:'livekit', action:'connect', key:'example', secret:'fixture', revision:'v'}, 15000],
    [{type:'voiceAccount', id:1, provider:'groq', action:'status'}, 15000],
    [{type:'voiceAccount', id:1, provider:'openai', action:'status'}, 15000],
    [{type:'voiceAccount', id:1, provider:'openai', action:'connect', key:'synthetic', revision:'a'}, 15000],
    [{type:'voiceAccount', id:1, provider:'openai', action:'refresh', revision:'b'}, 15000],
    [{type:'voiceAccount', id:1, provider:'openai', action:'disconnect', revision:'c'}, 15000],
  ]);
});
