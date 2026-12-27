import { test, expect } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('voice options reflect installed engines and persist only available choices', async () => {
  const home = await mkdtemp(join(tmpdir(), 'voice-options-'));
  try {
    const child = Bun.spawn([process.execPath, '-e', String.raw`
      import { voiceOptions, setVoiceModel, transcribe } from './voice';
      import { ttsOptions, setTtsEngine } from './speech';
      import { chmod } from 'node:fs/promises';
      const root = process.env.HOME + '/.secretary/';
      for (const file of ['tokens.txt','encoder.onnx','decoder.onnx','joiner.onnx'])
        await Bun.write(root + 'asr/parakeet/' + file, 'fixture');
      for (const file of ['asr/sherpa-onnx-offline', 'tts/piper/piper']) {
        await Bun.write(root + file, '#!/bin/sh\ncase "$1" in */parakeet/*) echo \'{"text":"ok"}\';; *) exit 1;; esac');
        await chmod(root + file, 0o700);
      }
      for (const suffix of ['', '.json']) await Bun.write(root + 'tts/ru_RU-dmitri-medium.onnx' + suffix, 'fixture');
      await setVoiceModel('parakeet');
      await setTtsEngine('piper');
      const failures = await Promise.allSettled([setVoiceModel('gigaam'),setTtsEngine('inworld')]);
      const wav = Buffer.alloc(44);
      wav.write('RIFF'); wav.write('WAVE',8);
      console.log(JSON.stringify([await transcribe(wav), await voiceOptions(), await ttsOptions(), failures.map(f => f.status)]));
    `], {cwd:import.meta.dir, env:{PATH:process.env.PATH, HOME:home}, stdout:'pipe', stderr:'inherit'});
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const [text, asr, tts, failures] = JSON.parse(output);
    expect(text).toBe('ok');
    expect(asr.selected).toBe('parakeet');
    expect(tts.selected).toBe('piper');
    for (const group of [asr, tts]) expect(group.options.filter(o => o.available).map(o => o.id)).toEqual([group.selected]);
    expect(failures).toEqual(['rejected','rejected']);
  } finally { await rm(home,{recursive:true,force:true}); }
});

test('голос сохраняется для движка, не меняется внутри ответа, 429 останавливает очередь', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tts-voice-'));
  try {
    const child = Bun.spawn([process.execPath, '-e', String.raw`
      import { expect } from 'bun:test';
      import https from 'node:https';
      import { Readable } from 'node:stream';
      import { chmod } from 'node:fs/promises';
      const requests = [];
      let statusCode = 200;
      const original = https.request;
      https.request = (_, respond) => ({
        on() {},
        async end(body) {
          requests.push(JSON.parse(body).voiceId);
          if (requests.length === 1) await setTtsVoice('Timofey');
          respond(Object.assign(Readable.from(['{"result":{"audioContent":"YQ=="}}']), {statusCode}));
        }
      });
      expect((await import('node:https')).default.request).not.toBe(original);
      const { Speech, ttsOptions, setTtsVoice, setTtsEngine } = await import('./speech');
      const root = process.env.HOME + '/.secretary/';
      const initial = await ttsOptions();
      expect(initial.voice).toBe('Timofey');
      expect(initial.options.every(o => !o.available)).toBe(true);
      expect(initial.options.find(o => o.id === 'piper').voices).toEqual([]);
      await expect(setTtsVoice('Alyona')).rejects.toThrow();
      await Bun.write(root + 'inworld-key', 'fixture');
      await setTtsVoice('Alyona');
      await expect(setTtsVoice('unknown')).rejects.toThrow();
      await Bun.write(root + 'tts/piper/piper', '#!/bin/sh\nexit 1');
      await chmod(root + 'tts/piper/piper', 0o700);
      for (const suffix of ['', '.json']) await Bun.write(root + 'tts/ru_RU-dmitri-medium.onnx' + suffix, 'fixture');
      await setTtsEngine('piper');
      const piper = await ttsOptions();
      expect(piper.options.find(o => o.id === 'piper').voices).toEqual([{id:piper.voice,label:'Дмитрий'}]);
      await expect(setTtsVoice('Alyona')).rejects.toThrow();
      await setTtsVoice(piper.voice);
      await setTtsEngine('inworld');
      const options = await ttsOptions();
      expect(options.voice).toBe('Alyona');
      expect(options.options.find(o => o.id === 'inworld').voices.map(v => v.id)).toEqual(['Timofey','Alyona']);
      function answer() {
        return new Promise(resolve => {
          const speech = new Speech(event => {
            if (event.type !== 'speech_audio') resolve(event);
          });
          speech.start();
          speech.event({type:'opencode_result', text:'Первое предложение. Второе предложение.'});
          speech.end(false);
        });
      }
      expect((await answer()).type).toBe('speech_done');
      expect(requests).toEqual(['Alyona','Alyona']);
      statusCode = 429;
      expect(await answer()).toMatchObject({type:'speech_error', code:'rate_limit_exceeded', message:expect.stringMatching(/лимит.*429/i)});
      expect(requests).toEqual(['Alyona','Alyona','Timofey']);
      expect((await ttsOptions()).selected).toBe('inworld');
    `], {cwd:import.meta.dir, env:{HOME:home, HTTPS_PROXY:'http://127.0.0.1:1'}, stderr:'inherit'});
    expect(await child.exited).toBe(0);
  } finally { await rm(home,{recursive:true,force:true}); }
});

test('ключи голоса доступны Host, но не наследуются CLI и MCP', async () => {
  const keys = ['SECRETARY_OPENAI_ASR_KEY','SECRETARY_REALTIME_KEY','SECRETARY_REALTIME_ENDPOINT',
    'SECRETARY_REALTIME_MODEL','SECRETARY_CALL_KEY','SECRETARY_CALL_MODELS','SECRETARY_CALL_ENDPOINT',
    'SECRETARY_DEEPGRAM_KEY','SECRETARY_CARTESIA_KEY','SECRETARY_CARTESIA_VOICES'];
  const child = Bun.spawn([process.execPath, '-e', `
    import { voiceEnv } from './voice-env';
    import { prepareMcp } from './external-mcp';
    import { strict as assert } from 'node:assert';
    const { env } = await prepareMcp(undefined, undefined);
    for (const key of ${JSON.stringify(keys)}) {
      assert.equal(voiceEnv[key], 'fixture');
      assert.equal(env[key], undefined);
      assert.equal(process.env[key], undefined);
    }
  `], {cwd:import.meta.dir, env:Object.fromEntries(keys.map(key=>[key,'fixture'])), stderr:'inherit'});
  expect(await child.exited).toBe(0);
});

test('Vercel читает только закрытый файл владельца и убирает путь из окружения', async () => {
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync('/tmp/voice-key-');
  try {
    const path = dir+'/key';
    fs.writeFileSync(path,'fixture\n',{mode:0o600});
    fs.symlinkSync(path,dir+'/link');
    async function check(file:string, expected?:string, direct?:string) {
      const child = Bun.spawn([process.execPath,'-e',`
        import {voiceEnv} from './voice-env';
        if (voiceEnv.SECRETARY_VERCEL_VOICE_KEY !== ${JSON.stringify(expected)} ||
            process.env.SECRETARY_VERCEL_VOICE_KEY_FILE || process.env.SECRETARY_VERCEL_VOICE_KEY) process.exit(1);
      `],{cwd:import.meta.dir,env:{SECRETARY_VERCEL_VOICE_KEY_FILE:file,SECRETARY_VERCEL_VOICE_KEY:direct}});
      expect(await child.exited).toBe(0);
    }
    await check(path,'fixture');
    await check(path,'explicit','explicit');
    await check(dir+'/link');
    await check(dir+'/missing');
    fs.writeFileSync(path,'bad\nvalue');
    await check(path);
    fs.writeFileSync(path,'fixture');
    fs.chmodSync(path,0o644);
    await check(path);
  } finally { fs.rmSync(dir,{recursive:true}); }
});

test('Отмена чтения останавливает Piper, даже если процесс игнорирует SIGTERM', async () => {
  const home = await mkdtemp(join(tmpdir(), 'voice-piper-'));
  try {
    const child = Bun.spawn([process.execPath, '-e', String.raw`
      import {piperReport} from './speech';
      import {chmodSync,existsSync} from 'node:fs';
      const root=process.env.HOME+'/.secretary/tts/';
      const bin=root+'piper/piper';
      await Bun.write(bin, '#!/bin/sh\ntrap "" TERM\n: > "$HOME/ready"\nexec /bin/sleep 3\n');
      chmodSync(bin,0o700);
      for(const suffix of ['', '.json']) await Bun.write(root+'ru_RU-dmitri-medium.onnx'+suffix,'fixture');
      const controller=new AbortController();
      const result=piperReport('Проверка',controller.signal).then(()=>false,()=>true);
      const start=Date.now();
      while(!existsSync(process.env.HOME+'/ready') && Date.now()-start<1000) await Bun.sleep(10);
      if(!existsSync(process.env.HOME+'/ready')) process.exit(1);
      controller.abort();
      if(!await result || Date.now()-start>2000) process.exit(1);
    `],{cwd:import.meta.dir,env:{HOME:home},stderr:'inherit'});
    expect(await child.exited).toBe(0);
  } finally { await rm(home,{recursive:true,force:true}); }
});
