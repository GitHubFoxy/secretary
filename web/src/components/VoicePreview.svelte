<script>
  import { decodePCM } from '../pcm-base64.js';
  import { onDestroy } from 'svelte';
  import { rate } from '../realtime-call.js';

  let {realtime, tts, voice} = $props();
  let context = $state.raw(null), error = $state('');

  function stop() {
    context?.close();
    context = null;
  }
  onDestroy(stop);

  async function preview() {
    if (context) return stop();
    error = '';
    let audio;
    try {
      context = audio = new AudioContext();
      const [{audio:data}] = await Promise.all([realtime.preview(tts, voice), audio.resume()]);
      if (context !== audio) return;
      const bytes = decodePCM(data);
      if (!bytes.length || bytes.length % 2) throw Error();
      const pcm = new DataView(bytes.buffer);
      const buffer = audio.createBuffer(1, bytes.length / 2, rate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < channel.length; i++) channel[i] = pcm.getInt16(i * 2, true) / 32768;
      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(audio.destination);
      source.onended = () => { if (context === audio) stop(); };
      source.start();
    } catch {
      if (audio && audio !== context) return;
      stop();
      error = 'Образец недоступен. Провайдер может не поддерживать предпрослушивание.';
    }
  }
</script>

{#if !tts || !realtime.preview}
  <p class="px-2 text-xs text-neutral-400">В этом режиме предпрослушивание недоступно.</p>
{:else}
  <p class="px-2 py-1 text-xs text-neutral-400">За образец могут списать деньги или квоту.</p>
  <button class="btn" onclick={preview}>{context ? 'Остановить' : 'Прослушать голос'}</button>
  {#if error}<p role="alert">{error}</p>{/if}
{/if}
