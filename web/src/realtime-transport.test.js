import {test, expect} from 'bun:test';
import {realtimeTransport} from './realtime-transport.js';

test('closed and replaced calls cannot send or receive audio', async () => {
  let call = {id:1,callId:'a',ready:Promise.resolve(true)};
  const commands = [], events = [];
  const rt = realtimeTransport(async command => { commands.push(command); }, () => call);
  await rt.start('model','voice', event => events.push(event));
  rt.event({callId:'b',kind:'audio'});
  rt.event({callId:'a',kind:'audio'});
  await rt.audio('AQI=');
  await rt.commit();
  await rt.cancel(80);
  await rt.stop();
  rt.event({callId:'a',kind:'done'});
  await rt.audio('ignored');
  expect(events).toEqual([{callId:'a',kind:'audio'}]);
  expect(commands.map(c => c.type)).toEqual(['realtimeStart','realtimeAudio','realtimeCommit','realtimeCancel','realtimeStop']);
  const start = rt.start('model','voice', () => {});
  call = {...call,callId:'b'};
  await expect(start).rejects.toThrow();
  expect(commands).toHaveLength(5);
});
