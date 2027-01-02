<script>
  import NoticeChat from './NoticeChat.svelte';
  import {noticeChatId} from '../notice-chat.js';
  import PhotoAlbum from './PhotoAlbum.svelte';
  import { albumAttachments, ownerAttachments, seriesPhotos } from '../photo-albums.js';
  import { fileUrl, isHtml, isMarkdown } from '../attachment.js';
  import { reportNotice } from '../../../server/worker-notice.js';
  import { getContext } from 'svelte';
  import DownloadCard from './DownloadCard.svelte';
  const openArtifact = getContext('openArtifact');
  import RetryPhoto from './RetryPhoto.svelte';
  import Visual from './Visual.svelte';
  import { deliveryCaption } from '../pending-message.js';
  import StepJournal from './StepJournal.svelte';
  import AppCard from './AppCard.svelte';
  import MarkdownViewer from './MarkdownViewer.svelte';
  import Markdown from './Markdown.svelte';
  import ApprovalCard from './ApprovalCard.svelte';
  import MediaPlayer from './MediaPlayer.svelte';
  import Report from './Report.svelte';
  import { memorySource } from '../memory-source.js';
  import Receipt from './Receipt.svelte';
  import Icon from './Icon.svelte';
  import ImageViewer from './ImageViewer.svelte';
  import ChatImage from './ChatImage.svelte';
  import { duration, parseVoice } from '../voice.js';
  import { videoText } from '../prepare-video.js';
  import { fileSize } from '../file-size.js';
  import { harnessInfo, modelLabel } from '../agents.js';

  let { onmemory, loadDiagnostics, sessionId, onsendQueued, ondecide, message: m, sessions = [], connected = false, restoreDisabled = false, onselect, onretryVoice, oncancelVoice, onrestorePreparing, onretryPreparing, ondiscardPreparing } = $props();

  let answer = $state();
  const remember = $derived(onmemory && memorySource(m) ? () => {
    // Use rendered text only. Markdown links can contain invisible destinations.
    const text = m.kind === 'agent' ? answer?.innerText : m.text;
    if (text?.trim()) onmemory(text.trim());
  } : null);

  const isImage = type => type.startsWith('image/');
  const isVideo = type => type.startsWith('video/');
  let viewed = $state(null);
  let htmlFile = $state(null);
  let documentFile = $state(null);
  function openFile(file) {
    if (isMarkdown(file)) documentFile = file;
    else htmlFile = file;
  }

</script>

{#snippet attachment(file)}
  <span class="my-2 flex items-center gap-2 rounded bg-neutral-700 px-3 py-2">
    <Icon name="file" class="size-6 shrink-0" />
    <span>
      {#if file.id && isMarkdown(file)}
        <button type="button" class="min-h-11 break-all text-left underline" onclick={() => openFile(file)}>{file.name}</button>
      {:else}<span class="block break-all">{file.name}</span>{/if}
      <span class="text-xs text-neutral-400">{fileSize(file.size)}</span>
      {#if file.id}
        {#if isHtml(file)}<button type="button" class="block underline" onclick={() => openFile(file)}>Открыть</button>{/if}
        <a class="block underline" href={fileUrl(file) + '?download'} download={file.name}>Скачать</a>
      {/if}
    </span>
  </span>
{/snippet}

{#snippet agent(a)}
  {@const info = harnessInfo(a.harness)}
  <span class="inline-flex items-center gap-1 whitespace-nowrap {info.accent}"><Icon name={a.harness} class="size-3.5" />{modelLabel(a.model)}{#if a.reasoning}<span class="text-neutral-500"> · {a.reasoning}</span>{/if}</span>
{/snippet}

<div data-message={m.key} class="min-w-0">
  {#if ['skill', 'secret', 'sudo'].includes(m.kind)}
    <ApprovalCard message={m} {connected} {ondecide} />  {:else if m.kind === 'activity'}
    <p class="truncate text-sm text-neutral-400">{m.text}</p>
  {:else if m.kind === 'progress'}
    <p class="text-sm leading-5 text-neutral-300"><span class="text-neutral-500">Сводка Codex · </span>{m.text}</p>
  {:else if m.kind === 'steps'}
    <StepJournal message={m} />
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
    {@const notice = reportNotice(m.text)}
    {#if notice}
      <div class="max-w-[85%] min-w-0 px-1"><p class="answer whitespace-pre-wrap break-words">{notice}</p></div>
    {:else}
      <div class="flex justify-start">
        <Report message={m} session={sessions.find(s => s.id === m.report.id)} {onselect} />
      </div>
    {/if}
    {#if m.sendNow && onsendQueued}
      <button type="button" class="btn-ghost min-h-11 text-xs" disabled={!connected} onclick={() => onsendQueued(m.queueId)}>Отправить сейчас</button>
    {/if}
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
          {#if !m.cleanLocal && !m.error}<span>· {m.acknowledged ? 'принято' : !connected ? deliveryCaption(m, connected) : m.uploadedCount < m.images?.length ? 'загрузка ' + m.uploadedCount + '/' + m.images.length : m.transcript ? 'отправляю…' : 'распознаю…'}</span>{/if}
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
  {:else if m.kind === 'user' || m.kind === 'cancelled' || m.kind === 'uncertain' || m.kind === 'preparing'}
    {@const body = reportNotice(m.reportText) ?? m.reportText ?? m.text}
    {@const voice = parseVoice(body)}
    {@const attachments = ownerAttachments(m.images)}
    {@const videoFile = m.images.find(image => image.file && isVideo(image.type))}
    <div class="flex flex-col items-end gap-1">
      {#if m.report}<span class="text-xs text-neutral-500">Отчёт #{m.report.id}</span>{/if}
      {#if m.images.some(image => image.video?.note)}
        {@const frame = m.images.find(image => image.video?.note)}
        {@const video = videoText(body)}
        {@const original = m.images.find(image => image.file && image.id === frame.originalId) || videoFile}
        {@const src = original ? fileUrl(original) : frame.url}
        {#if src}
          <MediaPlayer {src} video round poster={'data:' + frame.type + ';base64,' + frame.data} title="Видеосообщение" />
        {:else}
          <img class="size-[170px] rounded-full object-cover" src={'data:' + frame.type + ';base64,' + frame.data} alt="Кадр видеосообщения" />
        {/if}
        {#if video.transcript}<span class="flex max-w-[80%] gap-1.5 text-sm text-neutral-400"><Icon name="microphone" class="mt-0.5 size-3.5 shrink-0" />{video.transcript}</span>{/if}
      {:else}
        <div class="max-w-[85%] whitespace-normal break-words rounded-2xl rounded-br-md bg-neutral-800 px-4 py-2.5 text-[15px] leading-relaxed text-neutral-100 {m.kind === 'cancelled' ? 'line-through opacity-50' : ''}">
          <div class="contents">
            {#each attachments as image}
              {#if image.photos}
                <PhotoAlbum photos={image.photos} />
              {:else if image.file}
                {@render attachment(image)}
              {:else if image.video}
                {@const src = image.original ? fileUrl(image.original) : videoFile ? fileUrl(videoFile) : image.url}
                {@const poster = image.data ? `data:${image.type};base64,${image.data}` : ''}
                <span class="relative my-2 block w-fit max-w-full">
                  {#if src}
                    <MediaPlayer {src} video {poster} file={image.original || videoFile} />
                  {:else}
                    <img class="max-h-80 max-w-full rounded-lg" src={'data:' + image.type + ';base64,' + image.data} alt="Кадр видео" />
                    <span class="absolute bottom-2 left-2 flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-0.5 text-xs text-white">
                      <Icon name="video" class="size-3.5" />{image.video.seconds ? duration(image.video.seconds) : 'Видео'}
                    </span>
                  {/if}
                </span>
              {:else}
                {@const thumbnail = image.url || 'data:' + image.type + ';base64,' + image.data}
                <ChatImage fill={attachments.length > 1} src={thumbnail} original={image.original?.id && fileUrl(image.original)} name={image.original?.name || image.name}>
                  {#snippet fallback()}
                    {#if image.original}{@render attachment(image.original)}{:else}Нет превью{/if}
                  {/snippet}
                </ChatImage>
              {/if}
            {/each}
          </div>
          {#if voice}
            <span class="block whitespace-pre-wrap">{voice.text}</span>
            <span class="mt-1 flex items-center gap-1 text-xs tabular-nums text-neutral-400"><Icon name="microphone" class="size-3.5" />{voice.duration}</span>
          {:else if m.images.some(image => image.video)}
            {@const video = videoText(body)}<span class="whitespace-pre-wrap">{video.text}</span>{#if video.transcript}<span class="mt-1 flex gap-1.5 text-sm text-neutral-400"><Icon name="microphone" class="mt-0.5 size-3.5 shrink-0" />{video.transcript}</span>{/if}
          {:else}
            <span class="whitespace-pre-wrap">{body}</span>
          {/if}
        </div>
      {/if}
      {#if !m.report && (m.kind === 'user' || m.acknowledged)}
        <div class="flex flex-wrap items-center justify-end gap-1 text-xs text-neutral-400">
          {#if m.deliveryLabel}<span role="status">{m.deliveryLabel}</span>{/if}
          <Receipt onmemory={remember} message={m} />
        </div>
      {:else if m.kind === 'preparing'}
        <div class="flex max-w-[90%] items-center gap-1 text-right text-xs text-neutral-400">
          {#if !m.cleanLocal || m.error}<span role="status" class="break-words [overflow-wrap:anywhere]" class:text-red-400={m.error}>{deliveryCaption(m, connected)}</span>{/if}
          {#if m.cancellable}
            <details>
              <summary aria-label="Действия с сообщением" class="cursor-pointer list-none px-2 py-1">•••</summary>
              <button class="btn-ghost text-xs" onclick={() => ondiscardPreparing(m.id)}>Отменить отправку</button>
            </details>
          {/if}
        </div>
      {/if}
      {#if m.kind === 'cancelled'}<span role="status" class="max-w-[90%] break-all text-right text-xs text-neutral-500">{m.byOwner ? 'Отменено вами' : 'Отправка отменена'}</span>{/if}
      {#if m.kind === 'cancelled' && m.canRetryPhoto && m.retryPhotoId && m.clientMessageId && !m.report && !voice}
        <RetryPhoto {sessionId} message={m} {connected} />
      {/if}
      {#if m.kind === 'uncertain'}<span role="status" class="max-w-[90%] break-all text-right text-xs text-neutral-400">{m.agentReceived ? 'Исполнитель подтвердил приём' : m.hostReceived ? 'Host принял · приём исполнителем не подтверждён' : 'Доставка не подтверждена'}</span>{/if}
      {#if m.kind === 'preparing' && m.error}
        <div class="flex flex-wrap justify-end gap-1">
          {#if m.canRetry}<button class="btn-ghost min-h-10 text-sm text-violet-300" disabled={!connected} onclick={() => onretryPreparing(m.id)}>Повторить</button>{/if}
          {#if !m.uncertain}<button class="btn-ghost min-h-10 text-sm" disabled={restoreDisabled} onclick={() => onrestorePreparing(m.id)}>Вернуть в поле ввода</button>{/if}
          <button class="btn-ghost min-h-10 text-sm" onclick={() => ondiscardPreparing(m.id)}>Убрать из списка</button>
        </div>
      {/if}
    </div>
  {:else if m.kind === 'artifact'}
    <div class="w-full max-w-md">
      <button class="flex w-full max-w-md items-center gap-3 rounded-2xl border border-neutral-700 bg-neutral-900 p-4 text-left hover:bg-neutral-800" onclick={()=>openArtifact(m.id)}>
        <span class="rounded-lg bg-neutral-800 p-3 font-mono text-emerald-300">&lt;/&gt;</span>
        <span class="min-w-0 flex-1"><strong class="block break-words" class:truncate={!noticeChatId(m.title)}>{m.title}</strong><small class="text-neutral-400">Приватный HTML · Версия {m.version}</small></span>
        <span>Открыть</span>
      </button>
      <NoticeChat text={m.title} {onselect} />
    </div>
  {:else if m.kind === 'visual'}
    <Visual message={m} {sessionId} {connected} />
  {:else if m.kind === 'agent_preview'}
    <div class="max-w-[85%] min-w-0 px-1"><p class="stream-answer whitespace-pre-wrap break-words text-[15px] leading-relaxed">{m.text}</p></div>
  {:else if m.kind === 'error' && m.resourceNotice}
    <div class="max-w-[85%] min-w-0 px-1"><p class="answer whitespace-pre-wrap break-words">{m.text}</p></div>
  {:else if m.kind === 'error'}
    <p class="max-w-[85%] whitespace-pre-wrap break-words text-[15px] leading-relaxed text-red-400">Ошибка: {m.text}</p>
  {:else}
    <div class="flex justify-start">
      <div class="max-w-[85%] min-w-0 px-1">
        <div class="answer" bind:this={answer} data-seen={m.seenAt != null || undefined} data-reply={m.kind === 'agent' && !m.progress && !m.albumItems ? m.cursor : undefined}>
          {#if m.preview?.id}
            <AppCard preview={m.preview} />
          {:else if m.preview}
            <div class="mb-3 flex flex-col items-start gap-2 rounded-lg bg-neutral-800 p-3 text-sm text-neutral-100">
              <span>Страница доступна каждому, у кого есть ссылка, до {new Date(m.preview.expires_at).toLocaleString('ru-RU')}.</span>
              <a class="rounded-lg bg-neutral-700 px-3 py-2 hover:bg-neutral-600" href={m.preview.url} target="_blank" rel="noopener noreferrer">Открыть</a>
            </div>
          {/if}
          {#if m.albumItems}
            <PhotoAlbum photos={seriesPhotos(m.albumItems)} />
          {/if}
          {#each m.albumItems ? [] : albumAttachments(m.files || []) as file}
            {#if file.photos}
              <PhotoAlbum photos={file.photos} />
            {:else}
              {@const src = fileUrl(file)}
              <div class="mb-3 flex flex-col items-start gap-2">
                {#snippet download()}
                  <DownloadCard {file} />
                {/snippet}
                {#if isImage(file.type)}
                  <div class="relative max-w-full">
                    <ChatImage {src} original={src} name={file.name} fallback={download}>
                      {#snippet overlay()}<DownloadCard {file} compact />{/snippet}
                    </ChatImage>
                  </div>
                  {#if file.caption}<span class="whitespace-pre-wrap [overflow-wrap:anywhere]">{file.caption}</span>{/if}
                {:else if isVideo(file.type) || file.type.startsWith('audio/')}
                  <MediaPlayer {src} {file} video={isVideo(file.type)} title={file.name} />
                {:else if isMarkdown(file)}
                  <div class="flex max-w-full items-center gap-2 rounded-xl bg-neutral-800 p-2">
                    <button type="button" class="min-h-11 min-w-0 cursor-pointer px-2 text-left" onclick={() => openFile(file)}>
                      <span class="block break-all text-sm text-neutral-100">{file.name}</span>
                      <span class="text-xs text-neutral-400">Открыть Markdown · {fileSize(file.size)}</span>
                    </button>
                    <DownloadCard {file} compact />
                  </div>
                {:else}
                  {#if isHtml(file)}<button type="button" class="rounded-lg bg-neutral-700 px-3 py-2 text-sm text-white" onclick={() => openFile(file)}>Открыть</button>{/if}
                  {@render download()}
                {/if}
              </div>
            {/if}
          {/each}
          {#if m.text}<Markdown text={m.text} />{/if}
          {#if sessionId === 1 && m.kind === 'agent' && !m.progress && !m.report}
            <NoticeChat text={m.text} {onselect} />
          {/if}
        </div>
        {#if m.kind === 'agent' && !m.progress && m.cursor}<Receipt onmemory={remember} {loadDiagnostics} message={m} />{/if}
      </div>
    </div>
  {/if}
</div>

{#if documentFile}
  <MarkdownViewer file={documentFile} onclose={() => documentFile = null} />
{/if}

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

<style>
  .stream-answer, .answer > :global(.md) {
    width: fit-content;
    max-width: 100%;
    padding: 10px 15px;
    position: relative;
    border-radius: 17px;
    background-color: #1b1b1b;

    &::after {
      content: '';
      position: absolute;
      bottom: 0;
      left: -6px;
      width: 22px;
      height: 18px;
      background: inherit;
      clip-path: path('M6 0 C6 10 5 14 0 18 Q9 18 15 13 L22 0 Z');
      pointer-events: none;
    }
  }
</style>
