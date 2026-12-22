import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Cascade uses only configured cloud transports in an isolated HOME', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cloud-media-'));
  try {
    const child = Bun.spawn([process.execPath, '-e', String.raw`
      import assert from 'node:assert/strict';
      import https from 'node:https';
      import {Readable} from 'node:stream';
      import {voiceEnv} from './voice-env';
      import {mediaCatalog, openAsr, speakCloud} from './cloud-media';

      let socket, calls = 0;
      globalThis.WebSocket = class {
        readyState = 1;
        frames = [];
        constructor(url, options) {
          calls++;
          socket = this;
          this.url = new URL(url);
          this.auth = options.headers.Authorization;
          queueMicrotask(() => this.onopen());
        }
        send(data) { this.frames.push(typeof data === 'string' ? JSON.parse(data) : data); }
        emit(frame) { this.onmessage({data:JSON.stringify(frame)}); }
        close() { this.readyState = 3; }
      };
      https.request = globalThis.fetch = () => { calls++; throw Error('unexpected request'); };
      const empty = {asr:[],tts:[]};
      assert.deepEqual(mediaCatalog(), empty);
      voiceEnv.SECRETARY_CARTESIA_KEY = 'cart';
      voiceEnv.SECRETARY_CARTESIA_VOICES = ' , ';
      assert.deepEqual(mediaCatalog(), empty);
      await Bun.write(process.env.HOME + '/.secretary/inworld-key', 'fixture');
      assert.deepEqual(mediaCatalog().asr, []);
      process.env.SECRETARY_INWORLD_ASR = '1';
      Object.assign(voiceEnv, {
        SECRETARY_OPENAI_ASR_KEY:'open', SECRETARY_DEEPGRAM_KEY:'deep',
        SECRETARY_CARTESIA_VOICES:' one, two, one, ',
      });
      const {asr,tts} = mediaCatalog();
      assert.deepEqual(asr.map(a => a.id), ['inworld-realtime','realtime','deepgram']);
      assert.deepEqual(tts.map(t => [t.id,t.voices]), [['inworld',['Timofey','Alyona']],['cartesia',['one','two']]]);
      const {signal} = new AbortController();
      const output = [];
      const speak = (id,voice,s = signal) => speakCloud(id,voice,'Привет',s,b => output.push(b));
      assert.throws(() => openAsr('local'));
      await assert.rejects(speak('piper','one'));
      await assert.rejects(speak('cartesia','Timofey'));
      await assert.rejects(speak('inworld','one'));
      await assert.rejects(speak('cartesia','one',AbortSignal.abort()));
      assert.equal(calls,0);

      const iw = openAsr('inworld-realtime');
      await iw.ready;
      assert.equal(socket.auth,'Basic fixture');
      assert.equal(socket.frames[0].transcribeConfig.sampleRateHertz,24000);
      iw.audio('AQI=');
      const first = iw.finish();
      assert.deepEqual(socket.frames.slice(1),[{audioChunk:{content:'AQI='}},{closeStream:{}}]);
      socket.emit({result:{transcription:{isFinal:true,transcript:'Один'}}});
      socket.emit({result:{usage:{}}});
      assert.equal(await first,'Один');

      const ai = openAsr('realtime');
      await Promise.resolve();
      assert.equal(socket.auth,'Bearer open');
      assert.equal(socket.frames[0].session.audio.input.format.rate,24000);
      socket.emit({type:'session.updated'});
      await ai.ready;
      ai.audio('AQI=');
      const second = ai.finish();
      assert.equal(socket.frames[1].audio,'AQI=');
      assert.equal(socket.frames[2].type,'input_audio_buffer.commit');
      socket.emit({type:'conversation.item.input_audio_transcription.completed',transcript:'Два'});
      assert.equal(await second,'Два');

      const dg = openAsr('deepgram');
      await dg.ready;
      assert.equal(socket.auth,'Token deep');
      assert.equal(socket.url.origin + socket.url.pathname,'wss://api.deepgram.com/v1/listen');
      for (const [k,v] of Object.entries({language:'ru',sample_rate:'24000',encoding:'linear16',channels:'1'}))
        assert.equal(socket.url.searchParams.get(k),v);
      assert.throws(() => dg.audio('AQ=='));
      dg.audio('AQI=');
      const phrase = (transcript,is_final) => socket.emit({type:'Results',is_final,channel:{alternatives:[{transcript}]}});
      phrase('черновик',false);
      phrase('Три',true);
      const third = dg.finish();
      assert.deepEqual(socket.frames,[Buffer.from([1,2]),{type:'CloseStream'}]);
      phrase('четыре',true);
      socket.emit({type:'Metadata'});
      assert.equal(await third,'Три четыре');
      assert.equal(socket.readyState,3);
      for (const id of asr.map(a => a.id)) {
        const stream = openAsr(id);
        stream.stop();
        await assert.rejects(stream.ready);
        await assert.rejects(stream.finish());
      }
      const failed = openAsr('deepgram');
      await failed.ready;
      failed.audio('AQI=');
      const pending = failed.finish();
      socket.onclose();
      await assert.rejects(pending);
      assert.equal(calls,7);

      async function stream(id,voice) {
        const first = Promise.withResolvers();
        const before = output.length;
        const timer = setTimeout(()=>first.reject(new Error(id + ' buffered until EOF')), 1500);
        const finished = speakCloud(id,voice,'Привет',signal,b=>{
          output.push(b);
          first.resolve();
        });
        try {
          await Promise.race([first.promise, finished.then(()=>assert.fail('premature EOF'))]);
          assert.ok(output.length > before);
        } finally {
          clearTimeout(timer);
          endResponse?.();
          await finished;
        }
      }
      let endResponse;
      https.request = (options,respond) => ({
        on() {},
        end(body) {
          calls++;
          assert.equal(options.path,'/tts/v1/voice:stream');
          assert.equal(options.headers.Authorization,'Basic fixture');
          assert.equal(options.signal,signal);
          assert.equal(JSON.parse(body).voiceId,'Alyona');
          const wav = Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(40),Buffer.from([1,2])]);
          const line = JSON.stringify({result:{audioContent:wav.toString('base64')}});
          const response = new Readable({read() {}});
          endResponse = ()=>response.push(null);
          respond(Object.assign(response,{statusCode:200}));
          response.push(line.slice(0,8));
          response.push(line.slice(8) + '\n');
        },
      });
      await stream('inworld','Alyona');
      assert.deepEqual(output,['AQI=']);
      assert.equal(calls,8);

      globalThis.fetch = async (url,options) => {
        assert.equal(url,'https://api.cartesia.ai/tts/bytes');
        assert.equal(options.headers['X-API-Key'],'cart');
        assert.equal(options.signal,signal);
        const body = JSON.parse(options.body);
        assert.equal(body.voice.id,'two');
        assert.equal(body.transcript,'Привет');
        assert.deepEqual(body.output_format,{container:'raw',encoding:'pcm_s16le',sample_rate:24000});
        return new Response(new ReadableStream({start(c) {
          c.enqueue(Uint8Array.of(3)); c.enqueue(Uint8Array.of(4,5,6)); endResponse = ()=>c.close();
        }}));
      };
      await stream('cartesia','two');
      assert.deepEqual(Buffer.concat(output.map(b => Buffer.from(b,'base64'))), Buffer.from([1,2,3,4,5,6]));
      globalThis.fetch = async () => new Response('fail',{status:429});
      await assert.rejects(speak('cartesia','one'),/429/);
      globalThis.fetch = async () => new Response(Uint8Array.of(1));
      await assert.rejects(speak('cartesia','one'),/PCM16/);
      assert.equal(calls,8);
    `], {cwd:import.meta.dir, env:{HOME:home}, stderr:'pipe'});
    const error = await new Response(child.stderr).text();
    expect(await child.exited, error).toBe(0);
  } finally { await rm(home, {recursive:true, force:true}); }
});
