import { test, expect } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStreamAsr } from '../web/src/stream-asr.js';

test('GA transcription, selection and local fallback in an isolated Host', async () => {
  const home = await mkdtemp(join(tmpdir(), 'stream-asr-'));
  try {
    const child = Bun.spawn([process.execPath, '-e', String.raw`
      import assert from 'node:assert/strict';
      import {chmod} from 'node:fs/promises';
      import {StreamAsr, voiceOptions, setVoiceModel, transcribe} from './voice';
      import {createStreamAsr} from '../web/src/stream-asr.js';
      let socket, fail = false, silent = false, timer;
      globalThis.WebSocket = class {
        readyState = 1;
        events = [];
        constructor(url, options) {
          assert.equal(url, 'wss://api.openai.com/v1/realtime?intent=transcription');
          assert.equal(options.headers.Authorization, 'Bearer fixture');
          socket = this;
          queueMicrotask(() => this.onopen());
        }
        emit(type, transcript) { this.onmessage({data:JSON.stringify({type,transcript})}); }
        send(data) {
          const event = JSON.parse(data);
          this.events.push(event);
          if (event.type === 'session.update') this.emit(fail ? 'error' : 'session.updated');
          if (!silent && event.type === 'input_audio_buffer.commit') {
            this.emit('conversation.item.input_audio_transcription.delta');
            this.emit('conversation.item.input_audio_transcription.completed',' Привет ');
          }
        }
        close() { this.readyState = 3; }
      };
      const model = 'realtime';
      const { voiceEnv } = await import('./voice-env');
      assert.equal((await voiceOptions()).options.length, 2);
      await assert.rejects(setVoiceModel(model));
      assert.equal(socket, undefined);
      voiceEnv.SECRETARY_OPENAI_ASR_KEY = 'fixture';
      fail = true;
      assert.equal((await voiceOptions()).options.at(-1).available, false);
      await assert.rejects(setVoiceModel(model));
      fail = false;
      const server = new StreamAsr();
      const request = cmd => server.handle({callId:'a', ...cmd});
      const client = createStreamAsr(request);
      await assert.rejects(client.start());
      await setVoiceModel(model);
      const options = await voiceOptions();
      assert.equal(options.selected, model);
      assert.deepEqual(options.options.filter(o => o.streaming === true).map(o => o.id), [model]);
      assert.equal(socket.readyState, 3);
      client.start();
      client.audio('AQI=');
      client.audio('AwQ=');
      assert.equal(await client.commit(), 'Привет');
      assert.deepEqual(socket.events, [
        {type:'session.update', session:{type:'transcription', audio:{input:{
          format:{type:'audio/pcm',rate:24000},transcription:{model:'gpt-4o-transcribe',language:'ru'},turn_detection:null
        }}}},
        {type:'input_audio_buffer.append', audio:'AQI='},
        {type:'input_audio_buffer.append', audio:'AwQ='},
        {type:'input_audio_buffer.commit'}
      ]);
      assert.equal(socket.readyState, 3);
      const cmd = {streamId:'x',action:'start'};
      await request(cmd);
      await assert.rejects(request({...cmd,callId:'b',action:'stop'}));
      assert.equal(socket.readyState,1);
      await assert.rejects(request({...cmd,action:'audio',audio:'AQ=='}));
      assert.equal(socket.readyState,3);
      const originalTimeout = globalThis.setTimeout;
      globalThis.setTimeout = fn => { timer = fn; };
      await request(cmd);
      timer();
      assert.equal(socket.readyState,3);
      await assert.rejects(request({...cmd,action:'commit'}));
      silent = true;
      await request(cmd);
      await request({...cmd,action:'audio',audio:'AQI='});
      const result = request({...cmd,action:'commit'});
      timer();
      await assert.rejects(result);
      assert.equal(socket.readyState,3);
      globalThis.setTimeout = originalTimeout;
      const root = process.env.HOME + '/.secretary/asr/';
      for (const file of ['tokens.txt','encoder.onnx','decoder.onnx','joiner.onnx'])
        await Bun.write(root + 'parakeet/' + file, '');
      await Bun.write(root+'sherpa-onnx-offline', '#!/bin/sh\necho \'{"text":"local"}\'');
      await chmod(root+'sherpa-onnx-offline', 0o700);
      const wav = Buffer.alloc(44);
      wav.write('RIFF'); wav.write('WAVE',8);
      assert.equal(await transcribe(wav),'local');
      for (const suffix of ['tokens.txt','encoder_int8.onnx','decoder.onnx','joint.onnx'])
        await Bun.write(root + 'gigaam/gigaam_v3_e2e_rnnt_' + suffix, '');
      await Bun.write(root+'sherpa-onnx-offline', '#!/bin/sh\ncase "$1" in */parakeet/*) echo \'{"text":"parakeet"}\';; *) echo \'{"text":"gigaam"}\';; esac');
      for (const local of ['parakeet','gigaam']) {
        await setVoiceModel(local);
        assert.equal((await voiceOptions()).selected,local);
        await setVoiceModel(model);
        await setVoiceModel(model);
        assert.equal((await voiceOptions()).selected,model);
        assert.equal(await transcribe(wav),local);
      }
    `], {cwd:import.meta.dir, env:{HOME:home, PATH:process.env.PATH}, stderr:'inherit'});
    expect(await child.exited).toBe(0);
  } finally { await rm(home,{recursive:true,force:true}); }
});

test('stop rejects a pending commit and ignores late replies', async () => {
  const committed = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<{text:string}>();
  const actions: string[] = [];
  const client = createStreamAsr(async ({action}) => {
    actions.push(action);
    if (action === 'commit') { committed.resolve(); return reply.promise; }
  });
  await client.start();
  client.audio('AQI=');
  const result = client.commit();
  await committed.promise;
  client.stop();
  reply.resolve({text:'late'});
  await expect(result).rejects.toThrow('Запись отменена');
  expect(actions).toEqual(['start','audio','commit','stop']);
});
