<script>
  import { deliveryCaption } from '../pending-message.js';
  import AppCard from './AppCard.svelte';
  import Markdown from './Markdown.svelte';
  import ApprovalCard from './ApprovalCard.svelte';
  import MediaPlayer from './MediaPlayer.svelte';
  import Report from './Report.svelte';
  import Icon from './Icon.svelte';
  import ImageViewer from './ImageViewer.svelte';
  import { duration, parseVoice } from '../voice.js';
  import { videoText } from '../prepare-video.js';
  import { fileSize } from '../file-size.js';
  import { harnessInfo, modelLabel } from '../agents.js';

  let { ondecide, message: m, sessions = [], connected = false, restoreDisabled = false, onselect, onsendQueued, oncancelQueued, onretryVoice, oncancelVoice, onrestorePreparing, onretryPreparing, ondiscardPreparing } = $props();

  const isImage = type => type.startsWith('image/');
  const isVideo = type => type.startsWith('video/');
  // Картинку открываем внутри приложения: ссылка target="_blank" в Android-оболочке уводит в окно, откуда нет пути назад.
  let viewed = $state(null);
  let stepsOpen = $state(false);
  let htmlFile = $state(null);
  const isHtml = file => /\.html$/i.test(file.name);
  function openHtml(file) { htmlFile = file; }
  const fileUrl = file => `/files/${file.id}/${encodeURIComponent(file.name)}`;

  function shown(images) {
    const photos = images.filter(image => image.file && isImage(image.type));
    const explicit = images.some(image => image.originalId);
    return images
      .filter(image => !image.file || !(isImage(image.type) || isVideo(image.type)))
      .map(image => image.file ? image : { ...image, original: image.originalId ? images.find(file => file.file && file.id === image.originalId) : !explicit && !image.video ? photos.shift() : undefined });
  }

</script>

{#snippet agent(a)}
  {@const info = harnessInfo(a.harness)}
  <span class="inline-flex items-center gap-1 whitespace-nowrap {info.accent}"><Icon name={a.harness} class="size-3.5" />{modelLabel(a.model)}{#if a.reasoning}<span class="text-neutral-500"> · {a.reasoning}</span>{/if}</span>
{/snippet}

<div data-message class="min-w-0">
  {#if ['skill', 'secret', 'sudo'].includes(m.kind)}
    <ApprovalCard message={m} {connected} {ondecide} />  {:else if m.kind === 'activity'}
    <p class="truncate text-sm text-neutral-400">{m.text}</p>
  {:else if m.kind === 'steps'}
    <div class="max-w-[85%] text-sm text-neutral-400">
      <p class="truncate">{m.live ? m.activity : 'Рассуждения и шаги'}</p>
      {#if m.thinking}<p class="mt-1 line-clamp-3 whitespace-pre-wrap text-neutral-500">{m.thinking}</p>{/if}
      {#if m.steps.length}
        {@const last = m.steps[m.steps.length - 1]}
        <button type="button" class="mt-1 max-w-full break-words text-left" aria-expanded={stepsOpen} onclick={() => stepsOpen = !stepsOpen}>{stepsOpen ? '▾' : '▸'} {m.steps.length} шагов · {last.tool}{last.summary ? `: ${last.summary}` : ''}</button>
        {#if stepsOpen}<ul class="mt-1 space-y-1 pl-4">{#each m.steps as step}<li class="break-words">{step.tool}{step.summary ? `: ${step.summary}` : ''}</li>{/each}</ul>{/if}
      {/if}
    </div>
  {:else if m.kind === 'compaction'}
    <div class="flex items-center gap-2 text-xs text-neutral-400" role="note" aria-label="Контекст сжат">
      <div class="h-px flex-1 bg-neutral-800"></div>
      <span class="text-center">Контекст сжат{#if m.beforeTokens != null && m.afterTokens != null} · {new Intl.NumberFormat('ru', { notation: 'compact', maximumFractionDigits: 1 }).format(m.beforeTokens)} → {new Intl.NumberFormat('ru', { notation: 'compact', maximumFractionDigits: 1 }).format(m.afterTokens)} токенов{:else if m.beforeTokens != null} · до сжатия: {new Intl.NumberFormat('ru', { notation: 'compact', maximumFractionDigits: 1 }).format(m.beforeTokens)} токенов{/if} · <time datetime={m.time} title={new Date(m.time).toLocaleString('ru-RU')}>{new Date(m.time).toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'})}</time></span>
      <div class="h-px flex-1 bg-neutral-800"></div>
    </div>
  {:else if m.kind === 'switch'}
    <div class="flex items-center gap-2 text-xs text-neutral-400" role="note" aria-label="Модель переключена">
      <div class="h-px flex-1 bg-neutral-800"></div>
      <Icon name="switch" class="size-3.5 shrink-0" />
      <span class="flex flex-wrap items-center justify-center gap-x-1.5">{@render agent(m.from)}<span class="text-neutral-600">→</span>{@render agent(m.to)}</span>
      <div class="h-px flex-1 bg-neutral-800"></div>
    </div>
  {:else if m.kind === 'report'}
    <div class="flex justify-start">
      <Report message={m} session={sessions.find(s => s.id === m.report.id)} {onselect} />
    </div>
  {:else if m.kind === 'voice'}
    <div class="flex flex-col items-end gap-1">
      <div class="max-w-[85%] rounded-2xl rounded-br-md border bg-neutral-800 px-4 py-2.5 {m.error ? 'border-red-900' : 'border-transparent'}">
        {#if m.images?.length}
          <div class="mb-2 flex flex-wrap gap-1">
            {#each m.images as image}
              {#if image.url && !image.video}
                <button aria-label="Открыть фото к голосовому сообщению" onclick={() => viewed = {src:image.url, alt:image.name || 'Фото'}}>
                  <img src={image.url} alt="Фото" class="size-20 rounded-xl object-cover" />
                </button>
              {/if}
            {/each}
          </div>
        {/if}
        {#if m.text || m.transcript}
          <p class="mb-1 whitespace-pre-wrap text-[15px] leading-relaxed [overflow-wrap:anywhere]">{[m.text, m.transcript].filter(Boolean).join('\n\n')}</p>
        {/if}
        <div role="status" class="flex items-center gap-1 text-xs tabular-nums text-neutral-400">
          <Icon name="microphone" class="size-3.5" />{duration(m.seconds)}
          {#if !m.error}<span>· {m.acknowledged ? 'принято' : !connected ? deliveryCaption(m, connected) : m.uploadedCount < m.images?.length ? 'загрузка ' + m.uploadedCount + '/' + m.images.length : m.transcript ? 'отправляю…' : 'распознаю…'}</span>{/if}
        </div>
      </div>
      {#if !connected && !m.error && !m.dispatching && !m.acknowledged}
        <button class="btn-ghost text-xs" onclick={() => oncancelVoice(m)}>Отменить отправку</button>
      {/if}
      {#if m.error}
        <p role="alert" class="max-w-[85%] text-right text-xs text-red-400 [overflow-wrap:anywhere]">{m.error}</p>
        <div class="flex flex-wrap justify-end gap-1">
          <button class="btn-ghost min-h-11 text-sm text-violet-300" disabled={!connected} onclick={() => onretryVoice(m)}>{m.checkCall ? 'Проверить доставку' : 'Повторить'}</button>
          <button class="btn-ghost min-h-11 text-sm" onclick={() => oncancelVoice(m)}>Отменить</button>
        </div>
      {/if}
    </div>
  {:else if m.kind === 'user' || m.kind === 'queued' || m.kind === 'cancelled' || m.kind === 'uncertain' || m.kind === 'preparing'}
    {@const voice = parseVoice(m.text)}
    {@const videoFile = m.images.find(image => image.file && isVideo(image.type))}
    <div class="flex flex-col items-end gap-1">
      {#if m.images.some(image => image.video?.note)}
        {@const frame = m.images.find(image => image.video?.note)}
        {@const video = videoText(m.text)}
        {@const original = m.images.find(image => image.file && image.id === frame.originalId) || videoFile}
        {@const src = original ? fileUrl(original) : frame.url}
        {#if src}
          <MediaPlayer {src} video round poster={'data:' + frame.type + ';base64,' + frame.data} title="Видеосообщение" />
        {:else}
          <img class="size-[170px] rounded-full object-cover" src={'data:' + frame.type + ';base64,' + frame.data} alt="Кадр видеосообщения" />
        {/if}
        {#if video.transcript}<span class="flex max-w-[80%] gap-1.5 text-sm text-neutral-400"><Icon name="microphone" class="mt-0.5 size-3.5 shrink-0" />{video.transcript}</span>{/if}
      {:else}
        {@const attachments = shown(m.images).filter(image => !image.video || image.video === true || image.video.time === 0)}
        {@const album = attachments.filter(image => !image.file && !image.video).length > 1}
        <div class="max-w-[85%] whitespace-normal break-words rounded-2xl rounded-br-md bg-neutral-800 px-4 py-2.5 text-[15px] leading-relaxed text-neutral-100 {m.kind === 'queued' ? 'opacity-60' : ''} {m.kind === 'cancelled' ? 'line-through opacity-50' : ''}">
          <div class={album ? 'flex max-w-96 flex-wrap gap-1' : 'contents'}>
            {#each attachments as image}
              {#if image.file}
                <span class="my-2 flex items-center gap-2 rounded bg-neutral-700 px-3 py-2">
                  <Icon name="file" class="size-6 shrink-0" />
                  <span>
                    <span class="block break-all">{image.name}</span>
                    <span class="text-xs text-neutral-400">{fileSize(image.size)}</span>
                    {#if image.id && isHtml(image)}<button type="button" class="block underline" onclick={() => openHtml(image)}>Открыть</button><a class="block underline" href={fileUrl(image) + '?download'} download={image.name}>Скачать</a>{/if}
                  </span>
                </span>
              {:else if image.video}
                {@const src = image.original ? fileUrl(image.original) : videoFile ? fileUrl(videoFile) : image.url}
                <span class="relative my-2 block w-fit">
                  {#if src}
                    <MediaPlayer {src} video />
                  {:else}
                    <img class="max-h-80 max-w-full rounded-lg" src={'data:' + image.type + ';base64,' + image.data} alt="Кадр видео" />
                  {/if}
                  <span class="absolute bottom-2 left-2 flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-0.5 text-xs text-white">
                    <Icon name="video" class="size-3.5" />{image.video.seconds ? duration(image.video.seconds) : 'Видео'}
                  </span>
                </span>
              {:else}
                {@const thumbnail = image.url || 'data:' + image.type + ';base64,' + image.data}
                {@const alt = image.original?.name || image.name || 'Прикреплённое изображение'}
                <button type="button" class={album ? 'w-[calc(50%-0.125rem)]' : 'block max-w-full'}
                  aria-label="Открыть изображение" onclick={() => viewed = {src:image.original ? fileUrl(image.original) : thumbnail, alt}}>
                  <img class={album ? 'aspect-square w-full rounded-lg object-cover' : 'my-2 max-h-80 max-w-full rounded-lg'} src={thumbnail} {alt} />
                </button>
              {/if}
            {/each}
          </div>
          {#if voice}
            <span class="block whitespace-pre-wrap">{voice.text}</span>
            <span class="mt-1 flex items-center gap-1 text-xs tabular-nums text-neutral-400"><Icon name="microphone" class="size-3.5" />{voice.duration}</span>
          {:else if m.images.some(image => image.video)}
            {@const video = videoText(m.text)}<span class="whitespace-pre-wrap">{video.text}</span>{#if video.transcript}<span class="mt-1 flex gap-1.5 text-sm text-neutral-400"><Icon name="microphone" class="mt-0.5 size-3.5 shrink-0" />{video.transcript}</span>{/if}
          {:else}
            <span class="whitespace-pre-wrap">{m.text}</span>
          {/if}
        </div>
      {/if}
      {#if m.kind === 'preparing'}
        <span role="status" class="max-w-[90%] break-all text-right text-xs {m.error ? 'text-red-400' : 'text-neutral-400'}">{#if connected && !m.error && !m.dispatching && !m.acknowledged && m.uploadedCount != null}
            <progress class="mr-2 w-20 accent-violet-400" max={m.images.length} value={m.uploadedCount || undefined}></progress>
            Загружено {m.uploadedCount} из {m.images.length}
          {:else}{deliveryCaption(m, connected)}{/if}</span>
      {/if}
      {#if m.kind === 'queued'}<span role="status" class="max-w-[90%] break-all text-right text-xs text-neutral-500">{m.caption ?? (m.urgent ? 'Отправляется…' : 'В очереди…')}</span>{/if}
      {#if m.kind === 'cancelled'}<span role="status" class="max-w-[90%] break-all text-right text-xs text-neutral-500">{m.byOwner ? 'Отменено вами' : 'Отправка отменена'}</span>{/if}
      {#if m.kind === 'uncertain'}<span role="status" class="max-w-[90%] break-all text-right text-xs text-neutral-400">Не удалось подтвердить доставку. Проверьте историю перед повторной отправкой.</span>{/if}
      {#if m.kind === 'preparing' && m.cancellable}
        <button class="btn-ghost text-xs" onclick={() => ondiscardPreparing(m.id)}>Отменить отправку</button>
      {/if}
      {#if m.kind === 'preparing' && m.error}
        <div class="flex flex-wrap justify-end gap-1">
          {#if m.canRetry}<button class="btn-ghost min-h-10 text-sm text-violet-300" disabled={!connected} onclick={() => onretryPreparing(m.id)}>Повторить</button>{/if}
          {#if !m.uncertain}<button class="btn-ghost min-h-10 text-sm" disabled={restoreDisabled} onclick={() => onrestorePreparing(m.id)}>Вернуть в поле ввода</button>{/if}
          <button class="btn-ghost min-h-10 text-sm" onclick={() => ondiscardPreparing(m.id)}>Убрать из списка</button>
        </div>
      {/if}
      {#if m.kind === 'queued' && m.canCancel}<button class="btn-ghost" disabled={!connected} onclick={() => oncancelQueued(m.id)}>Отменить</button>{/if}
      {#if m.kind === 'queued' && m.sendNow}<button class="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-neutral-700 bg-neutral-900 px-3 py-1.5 text-xs text-neutral-200 transition-colors hover:border-neutral-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40" disabled={!connected} onclick={() => onsendQueued(m.id)}><Icon name="send" class="size-3.5" />{m.retry ? 'Повторить отправку' : 'Отправить сейчас'}</button>{/if}
    </div>
  {:else if m.kind === 'agent_preview'}
    <p class="max-w-[85%] whitespace-pre-wrap break-words px-1 text-[15px] leading-relaxed">{m.text}</p>
  {:else if m.kind === 'error'}
    <div class="flex justify-start">
      <p class="max-w-[85%] whitespace-pre-wrap break-words text-[15px] leading-relaxed text-red-400">Ошибка: {m.text}</p>
    </div>
  {:else}
    <div class="flex justify-start">
      <div class="max-w-[85%] min-w-0 px-1">
        {#if m.preview?.id}
          <AppCard preview={m.preview} />
        {:else if m.preview}
          <div class="mb-3 flex flex-col items-start gap-2 rounded-lg bg-neutral-800 p-3 text-sm text-neutral-100">
            <span>Страница доступна каждому, у кого есть ссылка, до {new Date(m.preview.expires_at).toLocaleString('ru-RU')}.</span>
            <a class="rounded-lg bg-neutral-700 px-3 py-2 hover:bg-neutral-600" href={m.preview.url} target="_blank" rel="noopener noreferrer">Открыть</a>
          </div>
        {/if}
        {#each m.files || [] as file}
          {@const src = fileUrl(file)}
          <div class="mb-3 flex flex-col items-start gap-2">
            {#if isImage(file.type)}
              <button type="button" aria-label="Открыть изображение" onclick={() => (viewed = { src, alt: file.name })}><img class="max-h-80 max-w-full rounded-lg" {src} alt={file.name} /></button>
            {:else if isVideo(file.type)}
              <MediaPlayer {src} video />
            {:else if file.type.startsWith('audio/')}
              <MediaPlayer {src} title={file.name} />
            {/if}
            {#if isHtml(file)}<button type="button" class="rounded-lg bg-neutral-700 px-3 py-2 text-sm text-white" onclick={() => openHtml(file)}>Открыть</button>{/if}
            <!-- ?download: сервер отдаёт файл как вложение, и Android WebView передаёт его системному загрузчику. -->
            <a href={src + '?download'} download={file.name} class="flex max-w-full items-center gap-2 rounded-lg bg-neutral-800 px-3 py-2 text-neutral-100 hover:bg-neutral-700">
              <Icon name="file" class="size-6 shrink-0" />
              <span class="min-w-0">
                <span class="block break-all text-sm">{file.name}</span>
                <span class="text-xs text-neutral-400">{fileSize(file.size)}</span>
              </span>
              <Icon name="download" class="ml-2 size-5 shrink-0 text-neutral-400" />
              <span class="sr-only">Скачать</span>
            </a>
          </div>
        {/each}
        {#if m.text}<Markdown text={m.text} />{/if}
      </div>
    </div>
  {/if}
</div>

{#if viewed}
  <ImageViewer {...viewed} onclose={() => viewed = null} />
{/if}

<svelte:window onkeydown={e => { if (htmlFile && e.key === 'Escape') htmlFile = null; }} />
{#if htmlFile}
  <div role="dialog" aria-modal="true" aria-label={htmlFile.name} class="fixed inset-0 z-40 flex flex-col bg-neutral-950">
    <header class="flex shrink-0 items-center justify-between gap-3 px-4 py-3 text-white">
      <span class="truncate">{htmlFile.name}</span>
      <button type="button" class="icon-btn" aria-label="Закрыть" onclick={() => htmlFile = null}><Icon name="close" /></button>
    </header>
    <iframe title={htmlFile.name} sandbox="allow-scripts" src={fileUrl(htmlFile) + '?preview'} class="min-h-0 w-full flex-1 bg-white"></iframe>
  </div>
{/if}
