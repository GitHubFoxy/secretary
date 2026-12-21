<script>
  import CallModel from './CallModel.svelte';
  import { onDestroy, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { wavFromRecording } from '../voice.js';
  import { VAD, hasVoice, voiceActivity, initialVoiceActivity } from '../voice-vad.js';
  import { isTurnComplete } from '../voice-turn.js';
  let {
    variant = 'sheet', mini = false, ontoggle, session, onchangeModel, speechError = false,
    voiceMessages = [], smartTurn = true, sessionId, running = false, processing = false, speaking = false,
    connected = false, openedAt = performance.now(), onstart, onvoice, onphoto, oncamera,
    onscreenshot, onstopspeech, onclose, onopenapp,
  } = $props();

  let listening = $state(false), starting = $state(false), hint = $state(''), level = $state(0);
  let camera = $state(null), video = $state(null), facing = $state('environment'), cameraStatus = $state('');
  let cameraRequest = 0;
  let recording = null, audio, autostarted = $state(false), disposed = false, lastKey = $state(null), timing;

  let captureController = new AbortController();
  $effect(() => {
    if (!connected) {
      untrack(() => { finish(false); stopCamera(); });
    } else if (!autostarted) {
      autostarted = true;
      untrack(() => listen(openedAt, true));
    }
  });
  $effect(() => { if (mini) untrack(stopCamera); });
  onDestroy(shutdown);
  $effect(() => { oncamera?.(connected && camera ? capture : null); });

  function stopCamera() { cameraRequest++; camera?.getTracks().forEach(track => track.stop()); camera = null; }
  async function openCamera() {
    stopCamera(); cameraStatus = '';
    const request = cameraRequest;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:facing}, audio:false});
      if (disposed || request !== cameraRequest) { stream.getTracks().forEach(track => track.stop()); return; }
      camera = stream;
    } catch (error) { if (request === cameraRequest) cameraStatus = 'Разрешите доступ к камере в настройках.'; }
  }
  $effect(() => { if (video && camera) video.srcObject = camera; });
  function capture() {
    if (!video?.videoWidth || !camera) throw new Error('Камера не включена');
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1568 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const [header, data] = canvas.toDataURL('image/jpeg', 0.8).split(',');
    if (!header.startsWith('data:image/jpeg')) throw new Error('Не удалось создать снимок');
    cameraStatus = 'Снимок сделан';
    return {type:'image/jpeg', data};
  }
  async function snapshot() {
    try { await onphoto(capture()); cameraStatus = 'Снимок отправлен'; }
    catch (error) { cameraStatus = 'Не удалось отправить снимок'; }
  }

  async function listen(press = performance.now(), first = false) {
    if (disposed || listening || starting || !connected) return;
    const {signal} = captureController;
    timing = {press};
    starting = true;
    hint = '';
    if (first) onstart?.();
    let media;
    try {
      const devices = navigator.mediaDevices;
      const audio = {echoCancellation:true, noiseSuppression:true, autoGainControl:true};
      if (devices.getSupportedConstraints?.().voiceIsolation) audio.voiceIsolation = true;
      try { media = await devices.getUserMedia({audio}); }
      catch (error) {
        if (signal.aborted || !audio.voiceIsolation || !['OverconstrainedError', 'TypeError', 'NotSupportedError'].includes(error.name)) throw error;
        delete audio.voiceIsolation;
        media = await devices.getUserMedia({audio});
      }
    }
    catch (error) {
      if (signal.aborted) return;
      starting = false;
      hint = error.name === 'NotAllowedError' ? 'Разрешите доступ к микрофону в настройках сайта или приложения и включите его снова.' : 'Микрофон недоступен. Проверьте устройство и повторите попытку.';
      return;
    }
    if (disposed || signal.aborted) { media.getTracks().forEach(track => track.stop()); return; }
    try { startRecorder(media, signal); }
    catch {
      media.getTracks().forEach(track => track.stop());
      finish(false);
      hint = 'Не удалось начать запись. Проверьте микрофон.';
    }
  }

  function startRecorder(media, signal) {
    const chunks = [], started = Date.now(), recorder = new MediaRecorder(media), active = {recorder, media, send:false, timing};
    recording = active;
    recorder.onerror = media.getAudioTracks()[0].onended = () => {
      if (recording !== active) return;
      finish(false);
      hint = 'Запись прервалась. Включите микрофон снова.';
    };
    recorder.ondataavailable = event => {
      chunks.push(event.data);
      active.snapshot?.();
      active.snapshot = null;
    };
    recorder.onstop = () => {
      media.getTracks().forEach(track => track.stop());
      const seconds = (Date.now() - started) / 1000;
      if (!active.send || signal.aborted || !connected || disposed) return;
      lastKey = crypto.randomUUID();
      const wav = wavFromRecording(chunks, {trim:false, lastSeconds:seconds - active.startSeconds});
      onvoice({id:sessionId, key:lastKey, seconds, timing:active.timing, immediate:active.interrupted === true, wav, signal});
    };
    recorder.start();
    starting = false; listening = true; timing.listening = performance.now();
    audio = new AudioContext();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 2 ** Math.round(Math.log2(audio.sampleRate * VAD.window / 1000));
    const samples = new Float32Array(analyser.fftSize);
    audio.createMediaStreamSource(media).connect(analyser);
    let vad = initialVoiceActivity();
    async function checkTurn() {
      active.checking = true;
      const lastLoud = active.lastLoud;
      try {
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => { active.snapshot = null; reject(new Error('Нет данных записи')); }, 1000);
          active.snapshot = () => { clearTimeout(timeout); resolve(); };
          recorder.requestData();
        });
        const wav = await wavFromRecording(chunks.slice(), {trim:false, lastSeconds:Math.min(8, (Date.now() - started) / 1000 - active.startSeconds)});
        if (recording !== active || active.lastLoud !== lastLoud) return;
        const complete = await isTurnComplete(wav, fetch, signal);
        if (recording !== active || active.lastLoud !== lastLoud) return;
        if (complete !== false) finish(true, true);
        else active.incomplete = true;
      } catch {
        if (recording === active && active.lastLoud === lastLoud) finish(true, true);
      } finally { active.checking = false; }
    }
    active.timer = setInterval(() => {
      if (recording !== active) return;
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
      level += (Math.min(1, rms * 4) - level) * 0.3;
      const voiced = rms >= VAD.floor && hasVoice(samples, audio.sampleRate);
      vad = voiceActivity(vad, rms, speaking && !active.interrupted, voiced);
      if (vad.speech && active.startSeconds == null) {
        active.startSeconds = Math.max(0, (Date.now() - started - vad.continuous - 400) / 1000);
      }
      if (!vad.silence) active.lastLoud = performance.now();
      if (vad.interrupt) { active.interrupted = true; onstopspeech?.(); }
      if (vad.end && !active.checking) {
        if (!smartTurn || (active.incomplete && vad.silence >= 2000)) finish(true, true);
        else if (!active.incomplete) checkTurn();
      }
      if (vad.silence === 0) active.incomplete = false;
      if (recording === active && Date.now() - started > 60000) finish(vad.speech >= VAD.speech, true);
    }, VAD.window);
  }

  function finish(send, restart = false) {
    if (!restart) {
      captureController.abort();
      captureController = new AbortController();
    }
    starting = false; listening = false;
    level = 0;
    audio?.close(); audio = null;
    if (recording) {
      if (send) { recording.timing.end = recording.lastLoud ?? performance.now(); }
      clearInterval(recording.timer);
      recording.send = send;
      if (recording.recorder.state !== 'inactive') recording.recorder.stop();
      recording.media.getTracks().forEach(track => track.stop());
    }
    recording = null;
    if (restart && !disposed && connected) listen();
  }

  function shutdown() {
    if (disposed) return;
    disposed = true;
    finish(false);
    stopCamera();
    oncamera?.(null);
    onstopspeech?.();
  }
  function focusControl(node) { node.focus({preventScroll:true}); }
  function close() { shutdown(); onclose?.(); }
  function chat() { shutdown(); if (onopenapp) onopenapp(); else onclose?.(); }

  const questionError = $derived(voiceMessages.find(item => item.key === lastKey)?.error);
  const issue = $derived(!connected ? (autostarted ? 'Запись остановлена. После подключения включите микрофон.' : '') : hint || questionError || (speechError ? 'Озвучка недоступна. Прочитайте ответ в чате.' : ''));
  const status = $derived(!connected ? (autostarted ? 'Нет связи' : 'Подключаюсь…') : speaking ? 'Говорю' : processing ? 'Распознаю речь' : running ? 'Думаю…' : starting ? 'Запрашиваю доступ' : listening ? 'Слушаю' : 'Микрофон выключен');
  const micLabel = $derived(starting ? 'Отменить включение' : listening ? 'Выключить микрофон' : 'Включить микрофон');
  const full = $derived(variant === 'full');
</script>

{#snippet wave(color)}
  <span class="mic-level flex h-5 items-center gap-[3px]" style:--level={level} aria-hidden="true">{#each [6, 12, 18, 12, 6] as height}<span class="w-[3px] rounded-full {color}" style:height="{height}px"></span>{/each}</span>
{/snippet}
{#snippet speakingWave()}
  <span class="flex h-5 items-center gap-[3px]" aria-hidden="true">{#each [0, 1, 2, 3, 4] as i}<span class="speaking-bar w-[3px] rounded-full bg-neutral-200" style:animation-delay="{i * 0.13}s"></span>{/each}</span>
{/snippet}
<svelte:window onpagehide={() => { finish(false); stopCamera(); }} onkeydown={e => { if (e.key === 'Escape' && !mini) close(); }} />

{#snippet controls()}
  <button class="icon-btn rounded-full {mini ? 'size-11' : 'size-14'} {listening ? 'bg-teal-300 text-neutral-950' : 'bg-white/15 text-white'}"
    aria-label={micLabel} title={micLabel} aria-pressed={listening} disabled={!connected}
    onclick={() => listening || starting ? finish(false) : listen()}>
    {#if listening}{@render wave('bg-neutral-950')}{:else}<Icon name="microphone" />{/if}
  </button>
  {#if speaking}<button class="icon-btn size-11 bg-white/10" aria-label="Остановить озвучку" onclick={onstopspeech}><Icon name="stop" /></button>{/if}
  <button class="icon-btn rounded-full {mini ? 'size-11' : 'size-14'} bg-red-600 text-white" aria-label="Завершить звонок" title="Завершить звонок" onclick={close}><Icon name="phone" class="size-5 rotate-[135deg]" /></button>
{/snippet}

{#if mini}
  <section aria-label="Звонок" class="fixed inset-x-0 top-0 z-50 flex items-center gap-2 bg-teal-950 px-3 text-white" style:padding-top="env(safe-area-inset-top)">
    <button class="flex h-16 min-w-0 flex-1 items-center gap-3 text-left" use:focusControl aria-label="Развернуть звонок" onclick={ontoggle}>
      <Icon name="expand" />
      <span class="min-w-0" role="status"><span class="block truncate">{!connected ? status : issue ? 'Ошибка звонка' : status}</span>
        <span class="block truncate text-xs text-teal-100">{listening ? 'Микрофон включён' : 'Микрофон выключен'}</span>
      </span>
    </button>
    {@render controls()}
  </section>
{/if}

<div class:hidden={mini} class="fixed inset-0 z-50 {full ? 'bg-neutral-950' : 'p-2'}" role="presentation" onclick={e => { if (e.target === e.currentTarget) close(); }}>
  <section aria-label="Звонок с Secretary" class="absolute inset-x-0 bottom-0 mx-auto flex flex-col bg-neutral-950 text-center text-white {full ? 'h-full' : 'max-h-[80dvh] max-w-lg rounded-t-3xl border border-white/10'}"
    style:padding-top={full ? 'max(env(safe-area-inset-top), 12px)' : '12px'} style:padding-bottom="max(env(safe-area-inset-bottom), 20px)">
    <header class="flex items-center justify-between px-4">
      {#if full && !mini}<button use:focusControl class="icon-btn size-11" aria-label="Свернуть звонок" onclick={ontoggle}><Icon name="chevron" /></button>{/if}
      <h1 class="flex items-center gap-2 text-sm font-semibold">{#if connected}<span aria-hidden="true" class="signal size-1.5 rounded-full bg-green-500"></span>{/if}Secretary</h1>
      <button class="min-h-11 px-2 text-sm text-teal-200" aria-label="Завершить звонок и открыть чат" onclick={chat}>В чат</button>
    </header>
    <div class="min-h-0 flex-1 overflow-y-auto px-5">
      <div class="mx-auto flex min-h-full max-w-lg flex-col justify-center py-4">
        <div class="mx-auto mb-4 grid place-items-center rounded-full border border-white/15 {full ? 'size-32' : 'size-16'} {listening || speaking ? 'signal bg-teal-400/20 shadow-[0_0_70px_#2dd4bf33]' : 'bg-white/5'}">
          {#if speaking}{@render speakingWave()}{:else if listening}{@render wave('bg-teal-200')}{:else}<Icon name="phone" />{/if}
        </div>
        <h2 role="status" class="text-2xl font-medium">{status}</h2>
        <p class="mb-4 mt-2 text-sm text-neutral-300">{listening ? 'Микрофон включён · Отправлю после паузы' : starting ? 'Разрешите доступ к микрофону' : 'Запись остановлена'}</p>
        {#if issue}<p role="alert" class="mb-3 text-sm text-amber-200">{issue}</p>{/if}
        {#if session}{#key session.harness}<CallModel {session} {connected} busy={running || processing || speaking} {onchangeModel} />{/key}{/if}
        <div class="mt-4 justify-center flex flex-wrap gap-2">
          {#if onscreenshot}<button class="btn-ghost" onclick={async () => { try { await onscreenshot(); cameraStatus = 'Снимок экрана отправлен'; } catch (error) { cameraStatus = 'Не удалось отправить экран'; } }}>Отправить экран при нажатии Power</button>{/if}
          <button class="btn-ghost" disabled={!connected} onclick={() => camera ? stopCamera() : openCamera()}>{camera ? 'Выключить камеру' : 'Камера'}</button>
          {#if camera}
            <button class="btn-ghost" onclick={() => { facing = facing === 'environment' ? 'user' : 'environment'; openCamera(); }}>Переключить камеру</button>
            <button class="btn-ghost" disabled={!connected} onclick={snapshot}>Снимок</button>
          {/if}
        </div>
        {#if camera}<video bind:this={video} autoplay playsinline muted class="mb-3 max-h-48 w-full rounded-lg object-contain"></video>{/if}
        {#if cameraStatus}<p role="status" class="mb-3 text-sm text-neutral-400">{cameraStatus}</p>{/if}
      </div>
    </div>
    <footer class="flex items-center justify-center gap-5 pt-3">{@render controls()}</footer>
  </section>
</div>

<style>
  button:focus-visible { outline: 2px solid white; outline-offset: 2px; }
  @media (prefers-reduced-motion: no-preference) {
    .mic-level { filter: brightness(calc(.6 + var(--level) * .8)); }
  }
</style>
