<script>
  import { getContext, onMount } from 'svelte';
  import createDOMPurify from 'dompurify';

  let {id, host, revision, close} = $props();
  const request = getContext('hostFetch');
  const api = '/api/artifacts/' + id;
  const purifier = createDOMPurify(window);
  let dialog, doc = $state(null), version = $state(0), notice = $state(''), busy = $state(false);
  let refresh = $state(0);
  onMount(() => dialog.showModal());

  function preview(html) {
    // Parse in inert template content. Never mount document nodes in Secretary.
    const template = document.createElement('template');
    template.innerHTML = html;
    for (const element of template.content.querySelectorAll('*')) {
      for (const attr of ['src','srcset','poster','background','data','href','xlink:href']) {
        if (attr === 'src' && element.localName === 'img' && /^data:image\//i.test(element.getAttribute(attr))) continue;
        element.removeAttribute(attr);
      }
    }
    const clean = purifier.sanitize(template.content, {
      USE_PROFILES:{html:true}, ADD_TAGS:['style'],
      FORBID_TAGS:['meta','base','link','form','iframe','object','embed','template'],
      FORBID_ATTR:['href','action','formaction','ping','target','autofocus','is']
    });
    return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><meta name="viewport" content="width=device-width,initial-scale=1">${clean}`;
  }
  let frame = $derived(doc && preview(doc.html));

  $effect(() => {
    revision; refresh;
    const url = version ? api+'/versions/'+version : api;
    const controller = new AbortController();
    const {signal} = controller;
    request(url,{signal}).then(async response => {
      if (!response.ok) throw Error();
      const data = await response.json();
      if (!signal.aborted) { doc = data; notice = ''; }
    }).catch(() => {
      if (!signal.aborted) { doc = null; notice = 'Документ недоступен'; }
    });
    return () => controller.abort();
  });

  let pending = $derived(doc && doc.version !== (version || doc.latest));

  async function restore() {
    if (pending || busy) return;
    busy = true;
    try {
      const response = await request(api+'/versions/'+doc.version+'/restore',{method:'POST',headers:{'If-Match':'"'+doc.latest+'"'}});
      if (response.status === 412) { notice = 'Документ изменён. Откройте свежую версию.'; return; }
      if (!response.ok) throw Error();
      version = 0;
    } catch { notice = 'Не удалось восстановить версию'; }
    finally { busy = false; }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(location.origin+'/?artifact='+id);
      notice = 'Ссылка скопирована. Нужен вход владельца.';
    } catch { notice = 'Скопируйте адрес из строки браузера'; }
  }
</script>

<dialog bind:this={dialog} onclose={close} aria-label="Приватный HTML" class="m-auto w-[96vw] max-w-6xl rounded-2xl bg-neutral-900 text-neutral-100 backdrop:bg-black/70">
  <div class="flex h-[90dvh] flex-col gap-2 p-3">
    <div class="flex items-center gap-2">
      <strong class="mr-auto truncate">{doc?.title ?? 'Приватный HTML'}</strong>
      <button onclick={close} aria-label="Закрыть" class="size-10 text-2xl">×</button>
    </div>
    {#if doc}
      <div class="flex flex-wrap gap-2 text-sm">
        <select aria-label="Версия" bind:value={version} disabled={busy} class="min-w-0 max-w-full rounded-lg bg-neutral-800 p-2">
          {#each doc.history as item}
            <option value={item.version === doc.latest ? 0 : item.version}>
              Версия {item.version}{item.version === doc.latest ? ' · текущая' : ''}{item.restoredFrom ? ' · из №'+item.restoredFrom : ''} · {item.created} UTC
            </option>
          {/each}
        </select>
        {#if doc.version !== doc.latest}
          <button class="rounded-lg bg-white px-3 py-2 text-black" onclick={restore} disabled={busy || pending}>Восстановить</button>
        {/if}
        <button class="rounded-lg bg-neutral-800 px-3 py-2" onclick={copy}>Ссылка</button>
        <a class="rounded-lg bg-neutral-800 px-3 py-2" download aria-disabled={pending || busy}
          href={pending || busy ? undefined : api+'/versions/'+doc.version+'/download?host='+encodeURIComponent(host)}>Скачать HTML</a>
      </div>
      {#if pending}<p class="flex-1">Загружаю версию…</p>{:else}
      <iframe title="Просмотр документа" class="min-h-0 w-full flex-1 rounded-lg bg-white" sandbox="" referrerpolicy="no-referrer" srcdoc={frame}></iframe>
      {/if}
      <small class="text-neutral-400">Только для владельца · Скрипты и внешние ресурсы отключены при просмотре. Скачивается оригинал.</small>
    {:else if !notice}
      <p>Открываю…</p>
    {:else}
      <button onclick={()=>refresh++}>Повторить</button>
    {/if}
    <span role="status">{notice}</span>
  </div>
</dialog>
