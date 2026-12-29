<script>
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  let { connection, connected, revision, onclose } = $props();
  let dialog, generation = 0;
  let items = $state([]), board = $state(false), query = $state(''), project = $state('');
  let draft = $state(null), busy = $state(false), error = $state(''), loadError = $state('');
  let dragged = $state(null), key = $state('');
  const labels = {todo:'К выполнению', doing:'В работе', done:'Готово'};
  const projects = $derived([...new Set([project,...items.map(t=>t.project)].filter(Boolean))].sort());
  let moving = $state(null);
  const projected = $derived(moving ? items.map(t =>
    t.id === moving.id && t.version === moving.version ? {...t,status:moving.status} : t) : items);
  const visible = $derived(projected.filter(t=>(!project || t.project===project) &&
    (t.text+' '+t.project).toLowerCase().includes(query.trim().toLowerCase())));
  const groups = $derived(board ? Object.keys(labels) : ['all']);

  onMount(()=>dialog.showModal());
  $effect(()=>{
    const seq = ++generation;
    if (connected && revision>=0) {
      connection.request({type:'todo',action:'list'}).then(data=>{
        if (seq===generation) { items=data.items; loadError=''; }
      },e=>{ if (seq===generation) loadError=e.message; });
    }
  });

  function close() {
    if (busy) return;
    if (draft) { draft=null; error=''; }
    else onclose();
  }
  async function save(change) {
    if (busy || !connected) return;
    busy=true;
    error='';
    try {
      if (change.status) moving = change;
      const result = await connection.request({type:'todo',...change}, 15000);
      if (moving && result.items?.[0]) {
        const updated = result.items[0];
        items = items.map(t => t.id === updated.id && t.version < updated.version ? updated : t);
      }
      draft=null;
    } catch (e) { error=e.message; }
    finally { moving=null; busy=false; }
  }
  function submit(e) {
    e.preventDefault();
    const {id,version,text,project} = draft;
    save(id ? {action:'edit',id,version,text,project} :
      {action:'add',texts:text.split('\n').map(s=>s.trim()).filter(Boolean),project});
  }
  function move(t,status) {
    if (!t || status===t.status) return;
    if (board) dialog.querySelector('[data-column="'+status+'"]')?.scrollIntoView({block:'nearest',inline:'center'});
    save({action:'edit',id:t.id,version:t.version,status});
  }
  async function grant() {
    try { key=(await connection.request({type:'todoGrant'})).key; }
    catch (e) { error=e.message; }
  }
</script>

<dialog bind:this={dialog} aria-label="Мои дела" oncancel={e=>{e.preventDefault();close();}}>
  <header>
    <h2>{draft ? draft.id ? 'Изменить дело' : 'Новые дела' : 'Мои дела'}</h2>
    {#if !draft}
      <button class="quiet" disabled={!connected} onclick={()=>key ? key='' : grant()}>CLI</button>
    {/if}
    <button class="quiet" aria-label="Закрыть" onclick={close}><Icon name="close" /></button>
  </header>
  {#if busy}<p role="status">Сохраняем…</p>{/if}
  {#if !connected || error || loadError}<p role="alert">{!connected ? 'Нет связи с Host' : error || loadError}</p>{/if}
  {#if draft}
    <form onsubmit={submit}>
      <label>{draft.id ? 'Текст' : 'Каждое дело с новой строки'}
        <textarea bind:value={draft.text} required rows="5" placeholder="Что нужно сделать?" disabled={busy}></textarea>
      </label>
      <label>Проект · необязательно
        <input bind:value={draft.project} list="todo-projects" maxlength="100" disabled={busy} />
      </label>
      <datalist id="todo-projects">{#each projects as p}<option value={p}></option>{/each}</datalist>
      <footer>
        {#if draft.id}
          <button type="button" class="danger" disabled={busy || !connected} onclick={()=>confirm('Удалить дело?') && save({action:'delete',id:draft.id,version:draft.version})}>Удалить</button>
        {/if}
        <button type="button" onclick={close}>Отмена</button>
        <button class="primary" disabled={busy || !connected || !draft.text.trim()}>Сохранить</button>
      </footer>
    </form>
  {:else}
    {#if key}<aside>Ключ CLI на 15 минут. Не пересылайте его.<code>{key}</code></aside>{/if}
    <nav>
      <button aria-pressed={!board} onclick={()=>board=false}>Список</button>
      <button aria-pressed={board} onclick={()=>board=true}>Канбан</button>
      <button class="primary" disabled={!connected || busy} onclick={()=>{key='';error='';draft={text:'',project};}}>+ Добавить</button>
    </nav>
    <div class="filters">
      <input type="search" aria-label="Поиск дел" placeholder="Найти дело" bind:value={query} />
      <select aria-label="Фильтр по проекту" bind:value={project}>
        <option value="">Все проекты</option>
        {#each projects as p}<option>{p}</option>{/each}
      </select>
    </div>
    <div class="body" class:board>
      {#each groups as group}
        {@const rows = visible.filter(t=>group==='all'||t.status===group)}
        <section data-column={group} aria-label={labels[group] || 'Список дел'} ondragover={e=>{if(board && dragged)e.preventDefault()}}
          ondrop={e=>{e.preventDefault();if(board)move(dragged,group);dragged=null;}}>
          {#if board}<h3>{labels[group]} · {rows.length}</h3>{/if}
          {#each rows as t (t.id)}
            <article draggable={board && !busy} ondragstart={e=>{dragged=t;e.dataTransfer.setData('text/plain',String(t.id));}} ondragend={()=>dragged=null}>
              <button class="check" aria-label={t.status==='done'?'Вернуть':'Завершить'} disabled={busy || !connected}
                onclick={()=>move(t,t.status==='done'?'todo':'done')}>
                <span class:done={t.status==='done'}>{#if t.status==='done'}<Icon name="check" class="size-4" />{/if}</span>
              </button>
              <button class="text" disabled={busy} onclick={()=>{error='';key='';draft={...t};}}>
                <span class:completed={t.status==='done'}>{t.text}</span>
                {#if t.project}<small>{t.project}</small>{/if}
              </button>
              <select aria-label={'Переместить дело №'+t.id} value={t.status} disabled={busy || !connected}
                onchange={e=>{move(t,e.currentTarget.value);e.currentTarget.value=t.status;}}>
                {#each Object.entries(labels) as [value,label]}<option {value}>{label}</option>{/each}
              </select>
            </article>
          {:else}
            <p>{query || project ? 'Ничего не найдено' : 'Пока нет дел'}</p>
          {/each}
        </section>
      {/each}
    </div>
  {/if}
</dialog>

<style>
  dialog { margin:auto; width:min(940px,96vw); max-width:none; max-height:90dvh; padding:clamp(12px,3vw,24px); background:#171717; color:#fafafa; border:1px solid #383838; border-radius:20px; color-scheme:dark; }
  dialog::backdrop { background:#000a }
  header, nav, footer, .filters { display:flex; align-items:center; gap:6px; margin-bottom:14px }
  h2 { font-size:1.25rem; font-weight:600; margin-right:auto }
  button,select,input,textarea { min-width:0; border-radius:10px; padding:8px 10px; font-size:14px; background:#262626; min-height:40px }
  button,select { cursor:pointer }
  button:disabled { opacity:.55 }
  @media(hover:hover) { button:hover { background:#3a3a3a } }
  button[aria-pressed=true] { background:#3a3a3a }
  .primary,.primary:hover { margin-left:auto; color:#171717; background:#f5f5f5; font-weight:550 }
  .quiet,.text,.check { background:transparent }
  .filters input { flex:1 }
  .filters select { max-width:48% }
  .body { overflow:auto; max-height:56dvh; overscroll-behavior:contain }
  .board { display:grid; grid-template-columns:repeat(3,minmax(min(76vw,230px),1fr)); gap:10px; scroll-snap-type:x proximity }
  .board section { padding:8px; background:#202020; border-radius:14px; min-height:220px; scroll-snap-align:start }
  h3 { font-weight:550; padding:6px 6px 12px }
  article { display:grid; grid-template-columns:auto 1fr auto; align-items:start; border-bottom:1px solid #333; padding:6px 0 }
  .board article { background:#2b2b2b; border-radius:12px; margin-bottom:8px; grid-template-columns:auto 1fr }
  .board article select { grid-column:2; justify-self:start }
  article select { font-size:12px; max-width:125px; color:#d4d4d4 }
  .text { text-align:left; overflow-wrap:anywhere; white-space:pre-wrap; padding-inline:4px; font-size:15px }
  .check { display:grid; place-items:center; width:38px }
  .check span { display:grid; place-items:center; width:18px; height:18px; border:1px solid #888; border-radius:6px }
  .check .done { background:#c7e9d8; color:#171717 }
  .completed { text-decoration:line-through; color:#999 }
  small { display:block; margin-top:5px; color:#a3a3a3 }
  p,aside { color:#aaa; padding:12px; font-size:14px }
  code { display:block; user-select:all; overflow-wrap:anywhere }
  label input,textarea { display:block; width:100%; margin:6px 0 16px }
  footer { justify-content:end; margin:0 }
  .danger,[role=alert] { color:#fca5a5 }
  .danger { margin-right:auto }
  @media(max-width:480px) { article {grid-template-columns:auto 1fr} article select {grid-column:2;justify-self:start} nav button {padding-inline:7px;font-size:13px} }
</style>
