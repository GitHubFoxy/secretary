<script>
  import { realtimeCall, rate } from '../realtime-call.js';
  import { streamRecognition } from '../stream-recognition.js';
  import worklet from '../realtime-worklet.js?url&no-inline';
  import CallModel from './CallModel.svelte';
  import { onDestroy, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { wavFromRecording } from '../voice.js';
  import { VAD, microphoneFrame, initialVoiceActivity } from '../voice-vad.js';
  import { isTurnComplete } from '../voice-turn.js';
  let {
    realtime, streamAsr, mini = false, ontoggle, session, onchangeModel, speechError = false,
    voiceMessages = [], smartTurn = true, sessionId, running = false, processing = false, speaking = false,
    connected = false, openedAt = performance.now(), onstart, onvoice, onphoto, oncamera,
    onscreenshot, onpausespeech, onstopspeech, onclose, onopenapp,
  } = $props();

  let listening = $state(false), starting = $state(false), hint = $state(''), level = $state(0);
  let camera = $state(null), video = $state(null), facing = $state('environment'), cameraStatus = $state('');
  let cameraRequest = 0;
  let recording = null, audio, autostarted = $state(false), disposed = false, lastKey = $state(null), timing;

  let catalog = $state([]), model = $state(''), voice = $state('');
  let phase = $state(''), latency = $state(null);
  let live, microphone;
  let streamingAsr = $state(''), pendingAsr = $state(false);
  function selectAsr(option) {
    const next = streamAsr && (option?.streaming ?? option?.id === 'realtime') ? option.id : '';
    if (next === streamingAsr) return;
    streamingAsr = next;
    // Loading the catalog must not discard an utterance already being recorded.
    if (!connected || model || (!listening && !microphone)) return;
    if (live?.busy || recording?.startSeconds != null) pendingAsr = true;
    else finish(false, true);
  }
  const selected = $derived(catalog.find(item => item.id === model));
  const talking = $derived(model ? phase === 'Озвучиваю' : speaking);

  $effect(() => {
    const api = realtime;
    if (!connected || !api) return;
    let stale = false;
    async function refresh() {
      let list;
      try { list = (await api.models()).filter(item => item.id && item.voices?.length); }
      catch { list = []; }
      if (stale || disposed) return;
      catalog = list;
      if (model && !selected?.voices.includes(voice)) {
        finish(false);
        model = voice = '';
        hint = 'Модель или голос недоступны. Выбран каскад. Включите микрофон.';
      }
    }
    refresh();
    return () => { stale = true; };
  });

  function choose(id, nextVoice) {
    const resume = listening || starting;
    finish(false);
    onstopspeech?.();
    model = id;
    voice = nextVoice ?? selected?.voices[0] ?? '';
    hint = '';
    latency = null;
    if (resume) listen();
  }

  function toggleMic() {
    if (!model || !live || starting || live.streaming) {
      if (listening || starting) finish(false);
      else listen();
      return;
    }
    listening = !listening;
    microphone.getAudioTracks()[0].enabled = listening;
    live.resetInput();
    level = 0;
  }

  async function startPcm(media, signal) {
    microphone = media;
    function fail(message) {
      if (signal.aborted || microphone !== media) return;
      finish(false);
      hint = message;
    }
    media.getAudioTracks()[0].onended = () => fail('Микрофон отключён');
    let context;
    try { context = audio = new AudioContext({sampleRate:rate}); }
    catch { return fail('Устройство не поддерживает звук 24 кГц'); }
    const id = sessionId;
    const active = () => !signal.aborted && connected && !disposed && listening && sessionId === id;
    function onLevel(rms) { level += (Math.min(1, rms * 4) - level) * 0.3; }
    try {
      const call = live = model ? realtimeCall(realtime, context, change => {
        if ('phase' in change) phase = change.phase;
        if (change.latency) latency = change.latency;
        if ('rms' in change) onLevel(change.rms);
      }, fail) : streamRecognition(streamAsr, media, {
        recognizing:() => { phase = 'Распознаю речь'; level = 0; },
        active, onLevel, fail, pause:onpausespeech, speaking:() => speaking, interrupt:() => onstopspeech?.(),
        deliver({end, ...item}) {
          timing.end = end;
          if (item.transcript) timing.recognized = performance.now();
          lastKey = crypto.randomUUID();
          onvoice({id, key:lastKey, timing, signal, ...item});
          finish(false, true);
        },
      });
      await Promise.all([context.resume(), context.audioWorklet.addModule(worklet), call.start(model, voice)]);
      if (signal.aborted || microphone !== media) return;
      const node = new AudioWorkletNode(context, 'microphone', {
        channelCount:1, channelCountMode:'explicit', numberOfOutputs:0,
        processorOptions:{size:rate * VAD.window / 1000},
      });
      node.onprocessorerror = () => fail('Запись прервалась');
      node.port.onmessage = ({data}) => {
        if (!listening || signal.aborted || microphone !== media) return;
        try { call.frame(data); }
        catch { fail('Не удалось передать звук'); }
      };
      context.createMediaStreamSource(media).connect(node);
      starting = false;
      listening = true;
      timing.listening = performance.now();
    } catch { fail('Не удалось подключить потоковое аудио'); }
  }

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
    if (model || streamingAsr) {
      return startPcm(media, signal);
    }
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
      vad = microphoneFrame(vad, samples, audio.sampleRate, speaking && !active.interrupted, onpausespeech);
      level += (Math.min(1, vad.rms * 4) - level) * 0.3;
      if ((vad.speech || vad.accepted || vad.interrupt) && active.startSeconds == null) {
        const buffered = vad.interrupt ? VAD.preroll : vad.continuous + 400;
        active.startSeconds = Math.max(0, (Date.now() - started - buffered) / 1000);
      }
      if (!vad.silence) active.lastLoud = performance.now();
      if (vad.interrupt) { active.interrupted = true; onstopspeech?.(); }
      if (vad.end && !active.checking) {
        if (!smartTurn || (active.incomplete && vad.silence >= 2000)) finish(true, true);
        else if (!active.incomplete) checkTurn();
      }
      if (vad.silence === 0) active.incomplete = false;
      if (recording === active && Date.now() - started > 60000) finish(vad.interrupted || vad.accepted, true);
    }, VAD.window);
  }

  function finish(send, restart = false) {
    pendingAsr = false;
    if (!restart) {
      captureController.abort();
      captureController = new AbortController();
    }
    starting = false; listening = false;
    level = 0;
    microphone?.getTracks().forEach(track => track.stop());
    microphone = null;
    if (!model) onpausespeech?.(false);
    live?.stop();
    live = null;
    phase = '';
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
  const issue = $derived(!connected ? (autostarted ? 'Микрофон выключен. После подключения включите микрофон.' : '') : hint || (model ? '' : questionError || (speechError ? 'Озвучка недоступна. Прочитайте ответ в чате.' : '')));
  const micStatus = $derived(listening ? 'Слушаю' : 'Микрофон выключен');
  const status = $derived.by(() => {
    if (!connected) return autostarted ? 'Нет связи' : 'Подключаюсь…';
    if (model) return phase || (starting ? 'Подключаюсь…' : micStatus);
    if (speaking) return 'Озвучиваю';
    if (phase || processing) return 'Распознаю речь';
    if (running) return 'Готовлю ответ';
    return starting ? 'Запрашиваю доступ' : micStatus;
  });
  const micLabel = $derived(starting ? 'Отменить включение' : listening ? 'Выключить микрофон' : 'Включить микрофон');

</script>

{#snippet wave(color)}
  <span class="mic-level flex h-5 items-center gap-[3px]" style:--level={level} aria-hidden="true">{#each [6, 12, 18, 12, 6] as height}<span class="w-[3px] rounded-full {color}" style:height="{height}px"></span>{/each}</span>
{/snippet}
{#snippet speakingWave()}
  <span class="flex h-5 items-center gap-[3px]" aria-hidden="true">{#each [0, 1, 2, 3, 4] as i}<span class="speaking-bar w-[3px] rounded-full bg-neutral-200" style:animation-delay="{i * 0.13}s"></span>{/each}</span>
{/snippet}
<svelte:window onpagehide={() => { finish(false); stopCamera(); }} onkeydown={e => { if (e.key === 'Escape' && !mini) close(); }} />

{#snippet controls()}
  <button class="icon-btn {mini ? 'size-11 rounded-full' : 'h-14 w-40 content-center gap-1 rounded-2xl'} {listening ? 'bg-teal-300 text-neutral-950' : 'bg-white/15 text-white'}"
    aria-label={micLabel} title={micLabel} aria-pressed={listening} disabled={!connected}
    onclick={toggleMic}>
    <Icon name="microphone" />
    {#if !mini}<span class="text-xs">{micLabel}</span>{/if}
  </button>
  {#if model ? phase : speaking}<button class="icon-btn size-11 bg-white/10" aria-label="Остановить озвучку" onclick={() => model ? live.cancel() : onstopspeech?.()}><Icon name="stop" /></button>{/if}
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

<div class:hidden={mini} class="fixed inset-0 z-50 bg-neutral-950">
  <section aria-label="Звонок с Secretary" class="flex h-full flex-col overflow-hidden text-center text-white"
    style:padding-top="env(safe-area-inset-top)" style:padding-bottom="max(env(safe-area-inset-bottom), 12px)">
    <header class="flex items-center justify-between px-4">
      {#if ontoggle && !mini}<button use:focusControl class="icon-btn size-11" aria-label="Свернуть звонок" onclick={ontoggle}><Icon name="chevron" /></button>{/if}
      <h1 class="flex items-center gap-2 text-sm font-semibold">{#if connected}<span aria-hidden="true" class="signal size-1.5 rounded-full bg-green-500"></span>{/if}Secretary</h1>
      <button class="min-h-11 px-2 text-sm text-teal-200" aria-label="Завершить звонок и открыть чат" onclick={chat}>В чат</button>
    </header>
    <div class="min-h-0 flex-1 overflow-y-auto px-3">
      <div class="mx-auto flex min-h-full max-w-lg flex-col justify-center py-1">
        <div class="mx-auto mb-2 grid size-[clamp(3rem,15dvh,8rem)] place-items-center rounded-full border border-white/15 {listening || talking ? 'signal bg-teal-400/20 shadow-[0_0_70px_#2dd4bf33]' : 'bg-white/5'}">
          {#if talking}{@render speakingWave()}{:else if listening}{@render wave('bg-teal-200')}{:else}<Icon name="phone" />{/if}
        </div>
        <h2 role="status" class="text-2xl font-medium">{status}</h2>
        <p class="mb-3 text-xs text-neutral-300">{listening ? 'Микрофон включён · Отправлю после паузы' : starting ? 'Разрешите доступ к микрофону' : connected ? 'Запись остановлена' : ''}</p>
        {#if pendingAsr}<p role="status" class="mb-2 text-xs text-teal-200">Новое распознавание — со следующей фразы</p>{/if}
        {#if issue}<p role="alert" class="mb-3 text-sm text-amber-200">{issue}</p>{/if}
        {#if catalog.length}
          <div class="mb-2 flex flex-wrap justify-center gap-1 text-sm">
            <select aria-label="Режим разговора" disabled={!connected} value={model ? 'native' : 'cascade'}
              onchange={e => choose(e.currentTarget.value === 'native' ? catalog[0].id : '')}>
              <option value="cascade">Каскад</option>
              <option value="native">Нативный</option>
            </select>
            {#if selected}
              <select aria-label="Нативная модель" disabled={!connected} value={model} onchange={e => choose(e.currentTarget.value)}>
                {#each catalog as item}<option value={item.id}>{item.name}</option>{/each}
              </select>
              <select aria-label="Голос" disabled={!connected} value={voice} onchange={e => choose(model, e.currentTarget.value)}>
                {#each selected.voices as name}<option value={name}>{name}</option>{/each}
              </select>
            {/if}
          </div>
          {#if model && latency}
            <p class="text-xs text-neutral-300">До звука ≈ {latency[0]} мс от конца речи · {latency[1]} мс от отправки</p>
          {/if}
        {/if}
        {#if !model && session}{#key session.harness}<CallModel onasr={selectAsr} {session} {connected} busy={running || processing || speaking} {onchangeModel} />{/key}{/if}
        <div class="mt-1 justify-center flex flex-wrap gap-2">
          {#if onscreenshot}<button class="btn-ghost" onclick={async () => { try { await onscreenshot(); cameraStatus = 'Снимок экрана отправлен'; } catch (error) { cameraStatus = 'Не удалось отправить экран'; } }}>Отправить экран при нажатии Power</button>{/if}
          <button class="btn-ghost" disabled={!connected} onclick={() => camera ? stopCamera() : openCamera()}>{camera ? 'Выключить камеру' : 'Камера'}</button>
          {#if camera}
            <button class="btn-ghost" onclick={() => { facing = facing === 'environment' ? 'user' : 'environment'; openCamera(); }}>Переключить камеру</button>
            <button class="btn-ghost" disabled={!connected} onclick={snapshot}>Снимок</button>
          {/if}
        </div>
        {#if camera}<video bind:this={video} autoplay playsinline muted class="mb-3 max-h-[18dvh] w-full rounded-lg object-contain"></video>{/if}
        {#if cameraStatus}<p role="status" class="mb-3 text-sm text-neutral-400">{cameraStatus}</p>{/if}
      </div>
    </div>
    <footer class="flex items-center justify-center gap-3 pt-1">{@render controls()}</footer>
  </section>
</div>

<style>
  select { max-width: 100%; background: #262626; border-radius: .6rem; padding: .6rem; }
  button:focus-visible { outline: 2px solid white; outline-offset: 2px; }
  @media (prefers-reduced-motion: no-preference) {
    .mic-level { filter: brightness(calc(.6 + var(--level) * .8)); }
  }
</style>
