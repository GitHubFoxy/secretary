<script>
  import { realtimeCall, rate } from '../realtime-call.js';
  import { streamRecognition } from '../stream-recognition.js';
  import worklet from '../realtime-worklet.js?url&no-inline';
  import { nativeOnly, savedRoute, saveRoute, directModels, supportsVoice } from '../call-route.js';
  import { activeAsr, loadVoiceOptions } from '../call-voice.js';
  import CallSurface from './CallSurface.svelte';
  import CallFace from './CallFace.svelte';
  import { onDestroy, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { wavFromRecording } from '../voice.js';
  import { VAD, microphoneFrame, initialVoiceActivity } from '../voice-vad.js';
  import { isTurnComplete } from '../voice-turn.js';
  let {
    delegated, realtime, streamAsr, view, onview, onprofile, speechError = '',
    voiceMessages = [], smartTurn = true, sessionId, running = false, processing = false, speaking = false,
    connected = false, openedAt = performance.now(), onstart, onvoice, onphoto, oncamera,
    onpausespeech, onstopspeech, onclose,
  } = $props();

  let listening = $state(false), starting = $state(false), hint = $state(''), level = $state(0);
  let camera = $state(null), video = $state(null), facing = $state('environment'), cameraStatus = $state('');
  let cameraRequest = 0;
  let demoVideo = $state(false);
  let recording = null, audio, autostarted = $state(false), disposed = false, lastKey = $state(null), timing;

  const saved = savedRoute();
  let catalog = $state([]), model = $state(saved.id), voice = $state(saved.voice);
  let checked = $state(false), storageWarning = $state(false);
  const unavailable = $derived(!!model && !supportsVoice(catalog, model, voice));
  const routeBusy = $derived(!connected || starting || running || processing || speaking || !!phase || (!!model && !checked));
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
  $effect(() => {
    if (!connected || !streamAsr || model) return;
    const controller = new AbortController();
    async function refresh() {
      try {
        const options = await loadVoiceOptions(controller.signal);
        if (!controller.signal.aborted) selectAsr(activeAsr(options));
      } catch {
        // Keep the existing recorded-audio fallback if streaming options are unavailable.
      }
    }
    refresh();
    return () => controller.abort();
  });
  const talking = $derived(model ? phase === 'Озвучиваю' : speaking);

  $effect(() => {
    const api = realtime;
    checked = false;
    catalog = [];
    if (!connected) return;
    let stale = false;
    async function refresh() {
      let list;
      try { list = directModels(await api.models()); }
      catch { list = []; }
      if (stale || disposed) return;
      catalog = list;
      checked = true;
    }
    refresh();
    return () => { stale = true; };
  });

  function choose(id, nextVoice) {
    if (routeBusy || (id && !supportsVoice(catalog, id, nextVoice))) return;
    if (live?.busy || live?.streaming || recording?.startSeconds != null) {
      hint = 'Дождитесь конца фразы перед сменой режима.';
      return;
    }
    const resume = listening;
    finish(false);
    onstopspeech?.();
    model = id;
    voice = id ? nextVoice : '';
    storageWarning = !saveRoute(model, voice);
    hint = '';
    latency = null;
    if (resume) listen();
  }

  let taskNotice = $state('');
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
        if ('task' in change) taskNotice = change.task;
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
    } else if (!autostarted && (!model || checked)) {
      autostarted = true;
      untrack(() => { onstart?.(model); if (!unavailable) listen(openedAt); });
    }
  });
  // Don't leave a camera capturing out of sight, even while permission is pending.
  $effect(() => { if (view === 'ball') untrack(stopCamera); });
  onDestroy(shutdown);
  $effect(() => { oncamera?.(connected && camera ? capture : null); });

  function stopCamera() { cameraRequest++; camera?.getTracks().forEach(track => track.stop()); camera = null; }
  async function openCamera() {
    stopCamera(); demoVideo = false; cameraStatus = '';
    const request = cameraRequest;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:facing}, audio:false});
      if (disposed || request !== cameraRequest) { stream.getTracks().forEach(track => track.stop()); return; }
      camera = stream;
      for (const track of stream.getVideoTracks()) track.onended = () => {
        if (camera === stream) stopCamera();
      };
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

  async function listen(press = performance.now()) {
    if (disposed || listening || starting || !connected || unavailable) return;
    const {signal} = captureController;
    timing = {press};
    starting = true;
    hint = '';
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
        active.startSeconds = Math.max(0, (Date.now() - started - VAD.preroll) / 1000);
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
    taskNotice = '';
    live?.stop();
    live = null;
    phase = '';
    latency = null;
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
  function close() { shutdown(); onclose?.(); }

  const questionError = $derived(voiceMessages.find(item => item.key === lastKey)?.error);
  const issue = $derived(!connected ? (autostarted ? 'Микрофон выключен. После подключения включите микрофон.' : '') : hint || (model ? '' : questionError || speechError));
  const micStatus = $derived(listening ? 'Слушаю' : 'Микрофон выключен');
  const status = $derived.by(() => {
    if (!connected) return autostarted ? 'Нет связи' : 'Подключаюсь…';
    if (model) return phase || (starting ? 'Подключаюсь…' : micStatus);
    if (speaking) return 'Озвучиваю';
    if (phase || processing) return 'Распознаю речь';
    if (running) return 'Готовлю ответ';
    return starting ? 'Запрашиваю доступ' : micStatus;
  });
  const micLabel = $derived(starting ? 'Отменить включение микрофона' : listening ? 'Выключить микрофон' : 'Включить микрофон');

  const mood = $derived(talking ? 'speak' : !connected || starting || issue ? 'idle'
    : status === 'Распознаю речь' ? 'recognize' : status === 'Готовлю ответ' ? 'think'
    : listening ? 'listen' : 'idle');

  function toggleCamera() {
    cameraStatus = '';
    if (camera) stopCamera();
    else openCamera();
  }
  function toggleVideoDemo() {
    stopCamera();
    cameraStatus = '';
    demoVideo = !demoVideo;
  }
</script>

<svelte:window onpagehide={() => { finish(false); stopCamera(); }}
  onkeydown={e => { if (e.key === 'Escape' && view !== 'ball') onview('ball'); }} />

<CallSurface camera={cameraPreview} {view} {onview} {onprofile} {openedAt} onclose={close}>
  {#snippet face()}
    <CallFace {mood} muted={!listening && !starting} {level} />
  {/snippet}
  {#snippet controls()}
    <div class="flex items-center justify-center gap-5">
      <button class="control" disabled={!connected} aria-label={camera ? 'Выключить камеру' : 'Камера'}
        aria-pressed={!!camera} onclick={toggleCamera}><Icon name="camera" /></button>
      <button class="control mic" aria-label={micLabel} title={micLabel}
        aria-pressed={listening} disabled={!connected || unavailable} onclick={toggleMic}>
        <Icon name={listening || starting ? 'microphone' : 'microphone-off'} class="size-6" />
      </button>
      <button class="control relative" aria-label="Видео (демо)" aria-pressed={demoVideo} onclick={toggleVideoDemo}>
        <Icon name="video" /><span class="absolute -bottom-1 text-[10px]">демо</span>
      </button>
    </div>
  {/snippet}
  {#snippet details()}
    <div class="text-center text-xs text-neutral-300">
      <span role="status">{status}</span>
      {#if delegated}
        <p role="status">Поручение №{delegated.id} · {delegated.status === 'running' ? 'в работе' : 'см. чат'}</p>
      {/if}
      {#if taskNotice}<p role="status" class="line-clamp-2 break-words">{taskNotice}</p>{/if}
      {#if pendingAsr}<p>Новое распознавание — со следующей фразы</p>{/if}
      {#if issue}<p role="alert" class="text-amber-200">{issue}</p>{/if}
      {#if connected && unavailable && checked}
        <p role="alert">Сохранённая модель или голос недоступны. Микрофон выключен.</p>
        {#if !nativeOnly}
          <button class="btn-ghost" disabled={routeBusy} onclick={() => choose('')}>Перейти на каскад</button>
        {/if}
      {/if}
      {#if storageWarning}<p role="alert">Выбор действует только в этом звонке.</p>{/if}
      {#if model && latency}<p>До звука ≈ {latency[0]} мс от конца речи · {latency[1]} мс от отправки</p>{/if}
      {#if cameraStatus}<p role="status">{cameraStatus}</p>{/if}
    </div>
  {/snippet}
</CallSurface>

{#snippet cameraPreview()}
    {#if camera}
      <div class="camera">
        <video bind:this={video} autoplay playsinline muted></video>
        <button aria-label="Переключить камеру" onclick={() => { facing = facing === 'environment' ? 'user' : 'environment'; openCamera(); }}>↻</button>
        <button aria-label="Снимок" title="Отправить снимок в чат" disabled={!connected} onclick={snapshot}><Icon name="camera" /></button>
      </div>
    {:else if demoVideo}
      <div class="mock">Видео · демо</div>
    {/if}
{/snippet}

<style>
  .control { display:grid;place-items:center;width:48px;height:48px;border-radius:50%;background:#ffffff14;color:white }
  .control[aria-pressed=true] { background:#ffd58b;color:#211912 }
  .control.mic {width:60px;height:60px}
  .mic[aria-pressed=false] {background:#ff9684;color:#34150e}
  .control:disabled {opacity:.55}
  .camera,.mock {width:100%;border-radius:16px;overflow:hidden;background:#272727;display:flex;flex-wrap:wrap}
  .camera video {width:100%;height:clamp(54px,12dvh,100px);object-fit:cover}
  .camera button {width:50%;height:44px;display:grid;place-items:center;font-size:22px}
  .mock {position:relative;isolation:isolate;padding:8px;font-size:11px;height:110px;background:linear-gradient(#804735,#f1b58b 70%,#412523 70%)}
  .mock::after {content:"";position:absolute;z-index:-1;top:38%;left:10%;width:40px;height:40px;border-radius:50%;background:#ffdd91;animation:sunset 3s ease-in-out infinite alternate}
  @keyframes sunset {to{transform:translate(38px,12px)}}
  @media(prefers-reduced-motion:reduce){.mock::after{animation:none}}
</style>
