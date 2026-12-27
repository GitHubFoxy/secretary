<script>
  import { realtimeCall, rate } from '../realtime-call.js';
  import { watchCallAudioRoute } from '../call-audio-route.js';
  import { resumeAudio } from '../speech.js';
  import LiveProposal from './LiveProposal.svelte';
  import CallModel from './CallModel.svelte';
  import { callCatalog } from '../call-catalog.svelte.js';
  import worklet from '../realtime-worklet.js?url&no-inline';
  import { nativeOnly, savedRoute, saveRoute, supportsRoute } from '../call-route.js';
  import CallSurface from './CallSurface.svelte';
  import CallFace from './CallFace.svelte';
  import { onDestroy, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { VAD, voiceActivity, initialVoiceActivity } from '../voice-vad.js';
  let {
    proposal, ondecide, routeHost, delegated, realtime, view, onview, onprofile,
    connected = false, openedAt = performance.now(), onstart, powerCheck, onlistening, onphoto, oncamera, onclose,
  } = $props();

  let listening = $state(false), starting = $state(false), hint = $state(''), level = $state(0);
  let camera = $state(null), video = $state(null), facing = $state('environment'), cameraStatus = $state('');
  let cameraRequest = 0;
  const hasMedia = !!navigator.mediaDevices?.getUserMedia;
  let audio, autostarted = $state(false), disposed = false;
  let route = $state.raw(untrack(() => savedRoute(routeHost)));
  const catalog = callCatalog(() => connected && realtime);
  const {id:model, voice} = $derived(route);
  let storageWarning = $state(false), phase = $state(''), latency = $state(null);
  let live, microphone, vad, inPhrase = $state(false);
  const checked = $derived(!model ? (catalog().cascadeReady || catalog().directReady) : model.mode === 'cascade' ? catalog().cascadeReady : catalog().directReady);
  const unavailable = $derived(!supportsRoute(catalog(), model, voice));
  const routeBusy = $derived(!connected || starting || inPhrase || !!phase || !checked);
  const talking = $derived(phase === 'Озвучиваю');

  function choose(next) {
    if (routeBusy || live?.streaming || !supportsRoute(catalog(), next.id, next.voice)) return;
    const resume = listening || !model;
    finish();
    route = next;
    storageWarning = !saveRoute(route, routeHost);
    hint = '';
    if (resume) listen();
  }

  let releaseRoute;
  let taskNotice = $state('');
  function toggleMic() {
    if (!live || starting || live.streaming) {
      if (listening || starting) finish();
      else listen();
      return;
    }
    listening = !listening;
    microphone.getAudioTracks()[0].enabled = listening;
    live.resetInput();
    vad = initialVoiceActivity();
    inPhrase = false;
    level = 0;
  }

  async function startPcm(media, signal) {
    microphone = media;
    function fail(message) {
      if (signal.aborted || microphone !== media) return;
      finish();
      hint = message;
    }
    media.getAudioTracks()[0].onended = () => fail('Микрофон отключён');
    let context;
    try { context = audio = new AudioContext({sampleRate:rate}); }
    catch { return fail('Устройство не поддерживает звук 24 кГц'); }
    vad = initialVoiceActivity();
    function onLevel(rms) {
      level += (Math.min(1, rms * 4) - level) * 0.3;
      // GPT-Live sends continuous PCM and has no local streaming flag.
      if (typeof model === 'string') {
        vad = voiceActivity(vad, rms, false);
        if (vad.silence >= VAD.silence) vad = initialVoiceActivity();
        inPhrase = !!vad.speech;
      }
    }
    try {
      const call = live = realtimeCall(realtime, context, change => {
        if ('phase' in change) phase = change.phase;
        if ('task' in change) taskNotice = change.task;
        if (change.latency) latency = change.latency;
        if ('rms' in change) onLevel(change.rms);
      }, fail);
      call.focus(!window.SecretaryCallAudio);
      await Promise.all([context.resume(), context.audioWorklet.addModule(worklet), call.start(model, voice)]);
      if (signal.aborted || microphone !== media) return;
      const node = new AudioWorkletNode(context, 'microphone', {
        channelCount:1, channelCountMode:'explicit', numberOfOutputs:0,
        processorOptions:{size:rate * VAD.window / 1000},
      });
      node.onprocessorerror = () => fail('Запись прервалась');
      node.port.onmessage = ({data}) => {
        if (!listening || signal.aborted || microphone !== media) return;
        try {
          call.frame(data);
          if (model.mode === 'cascade') inPhrase = call.streaming;
        } catch { fail('Не удалось передать звук'); }
      };
      context.createMediaStreamSource(media).connect(node);
      releaseRoute = watchCallAudioRoute({
        cascade: model.mode === 'cascade',
        recover: () => resumeAudio(context),
        onFocus: value => call.focus(value),
      });
      starting = false;
      listening = true;
      onlistening?.();
    } catch { fail('Не удалось подключить потоковое аудио'); }
  }

  let captureController = new AbortController();
  $effect(() => {
    if (!connected) {
      untrack(() => { finish(); stopCamera(); });
    } else if (!autostarted && checked) {
      autostarted = true;
      untrack(() => {
        if (!powerCheck) onstart?.(model);
        if (!unavailable) listen();
      });
    }
  });
  // Don't leave a camera capturing out of sight, even while permission is pending.
  $effect(() => { if (view === 'ball') untrack(stopCamera); });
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

  async function listen() {
    if (disposed || listening || starting || !connected || unavailable) return;
    const {signal} = captureController;
    const check = powerCheck;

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
    if (check) {
      // finish() must also stop the stream while the Android check is pending.
      microphone = media;
      const allowed = await check();
      if (disposed || signal.aborted) return;
      if (!allowed || document.hidden) return close();
      onstart?.(model);
    }
    return startPcm(media, signal);
  }

  function finish() {
    captureController.abort();
    captureController = new AbortController();
    inPhrase = false;
    starting = false; listening = false;
    level = 0;
    microphone?.getTracks().forEach(track => track.stop());
    microphone = null;
    taskNotice = '';
    releaseRoute?.();
    releaseRoute = undefined;
    live?.stop();
    live = null;
    phase = '';
    latency = null;
    audio?.close(); audio = null;
  }

  function shutdown() {
    if (disposed) return;
    disposed = true;
    finish();
    stopCamera();
    oncamera?.(null);
  }
  function close() { shutdown(); onclose?.(); }

  let diagnostics;
  const issue = $derived(!connected ? (autostarted ? 'Микрофон выключен. После подключения включите микрофон.' : '') : hint);
  const micStatus = $derived(listening ? 'Слушаю' : 'Микрофон выключен');
  const status = $derived(!connected ? 'Нет связи' :
    !checked || starting ? 'Подключаюсь…' : !model ? 'Микрофон выключен' : phase || micStatus);
  const micLabel = $derived(starting ? 'Отменить включение микрофона' : listening ? 'Выключить микрофон' : 'Включить микрофон');

  const mood = $derived(talking ? 'speak' : !connected || starting || issue ? 'idle'
    : phase === 'Готовлю ответ' ? 'think'
    : listening ? 'listen' : 'idle');

  function toggleCamera() {
    cameraStatus = '';
    if (camera) stopCamera();
    else openCamera();
  }
</script>

<svelte:window onpagehide={() => { finish(); stopCamera(); }}
  onkeydown={e => { if (e.key === 'Escape' && !diagnostics.open && view !== 'ball') onview('ball'); }} />

<CallSurface camera={cameraPreview} {view} {onview} {onprofile} {openedAt} onclose={close}>
  {#snippet face()}
    <CallFace {mood} muted={!listening && !starting} {level} />
  {/snippet}
  {#snippet controls()}
    <div class="flex items-center justify-center gap-5">
      <button class="control" disabled={!connected || !hasMedia} aria-label={camera ? 'Выключить камеру' : 'Камера'}
        aria-pressed={!!camera} onclick={toggleCamera}><Icon name="camera" /></button>
      <button class="control mic" aria-label={micLabel} title={micLabel}
        aria-pressed={listening} disabled={!connected || unavailable || !hasMedia} onclick={toggleMic}>
        <Icon name={listening || starting ? 'microphone' : 'microphone-off'} class="size-6" />
      </button>
      <button class="control" aria-label="Диагностика звонка" title="Диагностика звонка" aria-haspopup="dialog" onclick={() => diagnostics.showModal()}>
        <Icon name="gauge" />
      </button>
    </div>
  {/snippet}
  {#snippet details()}
    <div class="info text-center text-xs text-neutral-300">
      <div class="state" role="status" class:live={listening && connected} class:thinking={mood === 'think'} class:talking>
        <span class="meter" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
        {status}
      </div>
      {#if delegated}
        <p role="status">Поручение №{delegated.id} · {delegated.status === 'running' ? 'в работе' : 'см. чат'}</p>
      {/if}
      {#if taskNotice}<p role="status" class="line-clamp-2 break-words">{taskNotice}</p>{/if}
      {#if proposal}
        {#key proposal.token}
          <LiveProposal {proposal} {ondecide} />
        {/key}
      {/if}
      {#if !nativeOnly && checked}
        {#snippet settings()}
          <CallModel compact {connected} locked={routeBusy} catalog={catalog()} {route} onchoose={choose} />
        {/snippet}
        {#if proposal}
          <details>
            <summary class="cursor-pointer leading-[44px]">Модель звонка</summary>
            {@render settings()}
          </details>
        {:else}
          {@render settings()}
        {/if}
      {/if}
      {#if issue}<p role="alert" class="font-medium text-white">{issue}</p>{/if}
      {#if connected && model && unavailable && checked}
        <p role="alert">Сохранённая модель или голос недоступны. Микрофон выключен.</p>
        {#if !nativeOnly}
          <p>Выберите доступный режим или проверьте настройки в профиле.</p>
        {/if}
      {/if}
      {#if storageWarning}<p role="alert">Выбор действует только в этом звонке.</p>{/if}
      {#if cameraStatus}<p role="status">{cameraStatus}</p>{/if}
    </div>
  {/snippet}
</CallSurface>

<dialog bind:this={diagnostics} aria-label="Диагностика звонка" class="m-auto w-[min(90vw,360px)] rounded-3xl border border-white/10 bg-neutral-900 p-5 text-sm text-neutral-200 backdrop:bg-black/70">
  <h2 class="text-base font-medium text-white">Диагностика звонка</h2>
  {#if latency}
    <p class="mt-4 text-neutral-400">До звука · последний ответ</p>
    <dl class="my-3 space-y-2 tabular-nums">
      <div class="flex flex-wrap justify-between"><dt>От конца речи</dt><dd>≈ {latency[0]} мс</dd></div>
      <div class="flex flex-wrap justify-between"><dt>От отправки</dt><dd>≈ {latency[1]} мс</dd></div>
    </dl>
  {:else}
    <p class="mt-3 text-neutral-400">Пока нет замера времени до первого звука ответа.</p>
  {/if}
  <button class="btn mt-4 w-full" onclick={() => diagnostics.close()}>Закрыть</button>
</dialog>

{#snippet cameraPreview()}
    {#if camera}
      <div class="camera">
        <video bind:this={video} autoplay playsinline muted></video>
        <button aria-label="Переключить камеру" onclick={() => { facing = facing === 'environment' ? 'user' : 'environment'; openCamera(); }}>↻</button>
        <button aria-label="Снимок" title="Отправить снимок в чат" disabled={!connected} onclick={snapshot}><Icon name="camera" /></button>
      </div>
    {/if}
{/snippet}

<style>
  .info {display:grid; justify-items:center; gap:6px; max-width: min(390px, 90vw)}
  .state {display:flex; align-items:center; justify-content:center; gap:10px; font-size:17px; line-height:26px; font-weight:500; color:#fafafa; margin-bottom:5px}
  .meter {display:flex; align-items:center; gap:3px; height:22px; color:#aaa}
  .meter i {width:3px; height:4px; background:currentColor; border-radius:6px}
  .live .meter {color:#81ecc6}
  .thinking .meter {color:#bcb0ff}
  .talking .meter {color:#ffd572}
  :is(.live,.talking) i {animation:pulse 1.15s ease-in-out infinite alternate; height:8px}
  .meter i:nth-child(even) {animation-delay:-.65s}
  .meter i:nth-child(3) {animation-delay:-1s}
  @keyframes pulse {to {height:20px}}
  @media (prefers-reduced-motion:reduce) {.meter i {animation:none} .meter i:nth-child(even) {height:14px}}
  .control { display:grid;place-items:center;width:48px;height:48px;border-radius:50%;background:#ffffff10;color:white;border:1px solid #ffffff0f;cursor:pointer }
  .control[aria-pressed=true] { background:#fafafa;color:#151515 }
  .control.mic {width:58px;height:58px}
  .mic[aria-pressed=false] {background:#383838;color:white;box-shadow:inset 0 0 0 2px #bbb}
  .control:enabled:hover {filter:brightness(1.2);box-shadow:0 0 0 3px #ffffff20}
  button:focus-visible {outline:2px solid white;outline-offset:3px}
  .camera button:focus-visible {outline-offset:-3px}
  .control:disabled,.camera button:disabled {background:#ffffff08;color:#aaa;cursor:not-allowed}
  .camera {width:100%;border-radius:16px;overflow:hidden;background:#272727;display:flex;flex-wrap:wrap}
  .camera video {width:100%;height:clamp(54px,12dvh,100px);object-fit:cover;filter:grayscale(1)}
  .camera button {width:50%;height:44px;display:grid;place-items:center;font-size:22px}
</style>
