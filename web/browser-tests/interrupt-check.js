// PLAYWRIGHT=/path/to/playwright-core/index.mjs node web/browser-tests/interrupt-check.js /tmp/results
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const {chromium} = await import(process.env.PLAYWRIGHT || 'playwright-core');
const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
try {
  const page = await browser.newPage();
  let recording;
  await page.route('**/*', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === '/input.wav') return route.fulfill({path:recording, headers:{'Cache-Control':'no-store'}});
    if (pathname === '/') return route.fulfill({contentType:'text/html', body:'<!doctype html>'});
    if (!/^\/[\w-]+\.js$/.test(pathname)) return route.abort();
    return route.fulfill({path:new URL('../src' + pathname, import.meta.url).pathname});
  });
  await page.goto('https://mock.invalid/');
  await page.evaluate(async () => {
    const {playback} = await import('/speech.js');
    const {initialVoiceActivity, microphoneFrame} = await import('/voice-vad.js');
    const context = new OfflineAudioContext(1, 24000, 24000);
    const output = playback(context, () => {});
    const original = Float32Array.from({length:18000}, (_, i) => (i + 1) / 32768);
    function enqueue(offset) {
      const buffer = context.createBuffer(1, 6000, 24000);
      buffer.copyToChannel(original.subarray(offset, offset + 6000), 0);
      output.add(buffer);
    }
    enqueue(0);
    enqueue(6000);
    let vad = initialVoiceActivity(), seed = 42;
    const pauses = [];
    // Synthetic noisy voiced burst followed by silence, a false interruption.
    const steps = Array.from({length:10}, (_, i) => context.suspend((i + 1) * 0.025));
    const rendering = context.startRendering();
    for (const [i, step] of steps.entries()) {
      await step;
      const frame = new Float32Array(600);
      if (i < 7) {
        for (let j = 0; j < frame.length; j++) {
          seed = seed * 16807 % 2147483647;
          frame[j] = 0.1 * Math.sin(j * Math.PI / 60) + 0.1 * (seed / 2147483647 - 0.5);
        }
      }
      vad = microphoneFrame(vad, frame, 24000, output.playing, paused => {
        output.pause(paused);
        pauses.push(Math.round(context.currentTime * 24000));
        if (paused) enqueue(12000);
      });
      await context.resume();
    }
    const samples = (await rendering).getChannelData(0);
    if (vad.interrupted || pauses.length !== 2) throw Error('Expected one reversible pause');
    const [start, end] = pauses;
    for (let i = 0; i < samples.length; i++) {
      const index = i < start ? i : i < end ? -1 : i - (end - start);
      if (samples[i] !== (original[index] ?? 0)) throw Error('PCM mismatch at sample ' + i);
    }
  });
  for (const run of ['1','2','3']) {
    const dir = join(process.argv[2], run);
    const trace = await readFile(join(dir, 'trace.txt'), 'utf8');
    const cases = [...trace.matchAll(/^([\w-]+\.wav) reference.*\n-48 .*?, \((\d+), \d+\)\] \[\((\d+), (\d+)\)/gm)];
    assert.equal(cases.length, 4);
    for (const [, file, onset, start, end] of cases) {
      recording = join(dir, file);
      for (const done of [false, true]) {
        const result = await page.evaluate(async ({start, end, onset, done}) => {
          const {realtimeCall, rate} = await import('/realtime-call.js');
          // Only the offline renderer advances in steps. No microphone or speakers.
          const context = new OfflineAudioContext(1, (end - start + 500) * 24, rate);
          const input = await context.decodeAudioData(await (await fetch('/input.wav')).arrayBuffer());
          const left = input.getChannelData(0), right = input.getChannelData(1);
          let receive, played, cancelled;
          const call = realtimeCall({
            start(_, __, callback) { receive = callback; },
            audio() {}, commit() {},
            cancel(ms) { played = ms; cancelled = Math.round(context.currentTime * 1000); },
          }, context, () => {}, message => { throw Error(message); });
          call.start();
          const tone = Float32Array.from({length:600}, (_, i) => 0.1 * Math.sin(i * Math.PI / 60));
          for (let i = 0; i < 12; i++) call.frame(tone);
          for (let i = 0; i < 32; i++) call.frame(new Float32Array(600));
          for (let i = start * 24; i < end * 24; i += 2400) {
            const pcm = Int16Array.from(right.subarray(i, Math.min(i + 2400, end * 24)), x => Math.round(x * 32767));
            receive({kind:'audio', audio:btoa(String.fromCharCode(...new Uint8Array(pcm.buffer)))});
          }
          if (done) receive({kind:'done'});
          const steps = [];
          for (let ms = 25; ms <= onset - start + 1250; ms += 25) steps.push(context.suspend(ms / 1000));
          const rendering = context.startRendering();
          for (const [i, step] of steps.entries()) {
            await step;
            const offset = start * 24 + i * 600;
            call.frame(left.slice(offset, offset + 600));
            await context.resume();
          }
          const samples = (await rendering).getChannelData(0);
          let last = 0;
          const tail = samples.subarray(Math.ceil(played * 24) + 128);
          if (tail.some(x => x !== 0)) throw Error('Audio after truncation');
          for (let i = 0; i < samples.length; i += 120) {
            const energy = samples.subarray(i, i + 120).reduce((sum, x) => sum + x*x, 0);
            if (energy / 120 > 10 ** (-48 / 10)) last = i / 24 + 5;
          }
          return {last, played, cancelled, delay:last + start - onset};
        }, {start:+start, end:+end, onset:+onset, done});
        console.log(run, file, {done, ...result});
        assert.ok(result.delay >= 0 && result.delay <= 300);
        assert.ok(result.played <= result.cancelled && result.last <= result.played + 6);
      }
    }
  }
} finally { await browser.close(); }
