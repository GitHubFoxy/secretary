import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Inworld opt-in, availability and streaming on an isolated Host', async () => {
  const home = await mkdtemp(join(tmpdir(), 'inworld-asr-'));
  try {
    const child = Bun.spawn([process.execPath, '-e', String.raw`
      import assert from 'node:assert/strict';
      import {StreamAsr, voiceOptions, setVoiceModel} from './voice';
      let socket, failure;
      globalThis.WebSocket = class {
        readyState = 1;
        frames = [];
        constructor(url, options) {
          assert.equal(url, 'wss://api.inworld.ai/stt/v1/transcribe:streamBidirectional');
          assert.equal(options.headers.Authorization, 'Basic fixture');
          socket = this;
          queueMicrotask(() => failure === 'upgrade' ? this.onerror() : this.onopen());
        }
        emit(frame) { this.onmessage({data:JSON.stringify(frame)}); }
        text(transcript, isFinal) { this.emit({result:{transcription:{transcript,isFinal}}}); }
        send(data) {
          const frame = JSON.parse(data);
          this.frames.push(frame);
          if (failure === 'config') this.emit({error:{message:'fixture'}});
          if (frame.closeStream) {
            if (failure === 'wait') return;
            if (failure === 'disconnect' || !this.frames.some(f => f.audioChunk)) return this.onclose({code:1006});
            if (this.frames.length > 2 && failure !== 'interim') this.text(' мир! ', true);
            this.emit({result:{usage:{}}});
            // Real upstream sends usage but leaves the socket open.
          }
        }
        close() { this.readyState = 3; }
      };
      const id = 'inworld-realtime';
      const path = process.env.HOME + '/.secretary/';
      const hidden = async () => {
        assert.equal(JSON.stringify(await voiceOptions()).includes(id), false);
        await assert.rejects(setVoiceModel(id));
      };
      process.env.SECRETARY_INWORLD_ASR = '1';
      await hidden();
      await Bun.write(path+'inworld-key', 'fixture\n');
      process.env.SECRETARY_INWORLD_ASR = 'true';
      await hidden();
      assert.equal(socket, undefined);
      process.env.SECRETARY_INWORLD_ASR = '1';
      for (failure of ['upgrade','config','disconnect']) await hidden();
      failure = undefined;
      await setVoiceModel(id);
      const options = await voiceOptions();
      assert.equal(options.selected,id);
      assert.equal(options.options.find(o => o.id === id).available,true);
      assert(!JSON.stringify(options).includes('fixture'));
      const server = new StreamAsr();
      const send = (action,audio) => server.handle({callId:'a',streamId:'s',action,audio});
      await send('start');
      await send('audio','AQI=');
      const active = socket;
      active.text('П',false);
      const refreshed = await voiceOptions();
      assert.deepEqual(refreshed.options.filter(o => o.streaming === true).map(o => o.id), [id]);
      assert.equal(active.readyState,1);
      await send('audio','AwQ=');
      active.text('Привет,',true);
      active.text('ми',false);
      assert.deepEqual(await send('commit'),{text:'Привет, мир!'});
      assert.equal(active.readyState,3);
      assert.deepEqual(active.frames,[
        {transcribeConfig:{modelId:'inworld/inworld-stt-1.5',language:'ru',audioEncoding:'LINEAR16',sampleRateHertz:24000,numberOfChannels:1}},
        {audioChunk:{content:'AQI='}}, {audioChunk:{content:'AwQ='}}, {closeStream:{}}
      ]);
      await send('start');
      await assert.rejects(send('audio','AQ=='));
      assert.equal(socket.readyState,3);
      for (failure of ['disconnect','interim','wait']) {
        await send('start');
        await send('audio','AQI=');
        socket.text('часть',false);
        const pending = assert.rejects(send('commit'), /Поток распознавания прерван/);
        if (failure === 'wait') await send('stop');
        await pending;
      }
      delete process.env.SECRETARY_INWORLD_ASR;
      const offline = await voiceOptions();
      assert.equal(offline.selected, id);
      assert.equal(offline.options.find(o => o.id === id).available, false);
      await assert.rejects(setVoiceModel(id));
      await assert.rejects(send('start'));
    `], {cwd:import.meta.dir, env:{HOME:home}, stderr:'pipe'});
    expect(await new Response(child.stderr).text()).toBe('');
    expect(await child.exited).toBe(0);
  } finally { await rm(home,{recursive:true,force:true}); }
});
