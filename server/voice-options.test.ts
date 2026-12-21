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
    `], {cwd:import.meta.dir, env:{...process.env, HOME:home}, stdout:'pipe', stderr:'inherit'});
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
