<script>
  import { untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { noteTitle, notePreview, noteSessionId, openedNote, createNoteAutosave } from '../notes.js';
  let { open, sessionId, secretary = false, connection, connected, revision, onclose, oncount, onbusy } = $props();
  let notes = $state([]), editing = $state(null), title = $state(''), text = $state('');
  let editingSession = null, loadGeneration = 0;
  let loading = $state(false), saving = $state(false), removing = $state([]);
  const autosave = createNoteAutosave({request: command => connection.request(command, 30000), onError: error => status = 'Не сохранено: ' + error.message, onBusy: busy => { saving = busy; onbusy(busy); if (!busy) status = ''; }});
  let loadedKey = $state(''), minimized = $state(false);
  const scope = () => `${secretary ? 'all' : 'one'}:${sessionId}`;
  async function load(id, countOnly) {
    const generation = ++loadGeneration;
    loading = !countOnly;
    try {
      const result = await connection.request({type:'notes', id, countOnly});
      if (id === sessionId && generation === loadGeneration) {
        if (countOnly) return oncount(result.count ?? result.notes.length);
        notes = autosave.overlay(result.notes, id, secretary);
        oncount(notes.length);
        if (editing && !autosave.busy(editing)) {
          const note = openedNote(notes, editing);
          if (note) { title = note.title ?? ''; text = note.text; }
          else editing = null;
        }
      }
    }
    // Before the socket reconnects the request fails at once; revision++ on reconnect reloads, so this error is not shown.
    catch (error) { if (generation === loadGeneration && !error.disconnected) status = error.message; }
    finally { if (generation === loadGeneration) loading = false; }
  }
  let status = $state('');
  $effect(() => {
    if (sessionId != null) {
      revision;
      if (untrack(() => loadedKey) !== scope()) { autosave.flush(); editing = null; notes = autosave.overlay([], sessionId, secretary); loadedKey = scope(); }
      // A count refresh cannot validate old bodies after another client deletes a note.
      if (!open) {
        notes = autosave.overlay([], sessionId, secretary);
        title = text = '';
      }
      load(sessionId, !open);
    }
  });
  $effect(() => { if (connected) untrack(() => autosave.flush()); });
  $effect(() => { if (!open) untrack(() => { back(); minimized = false; }); });
  function save() {
    if (!editing) return;
    autosave.change({type:'noteSave', id:editingSession, noteId:editing, text, title});
    notes = autosave.overlay(notes, sessionId, secretary);
    oncount(notes.length);
  }
  function change(field, event) {
    if (field === 'title') title = event.target.value;
    else text = event.target.value;
    save();
  }
  function back() { autosave.flush(); editing = null; }
  function close() { back(); onclose(); }
  function add() {
    autosave.flush();
    editing = crypto.randomUUID(); editingSession = sessionId; title = ''; text = '';
    save(); autosave.flush();
  }
  function openNote(note) {
    if (editing === note.id) return;
    autosave.flush();
    editing = note.id; editingSession = noteSessionId(note, sessionId);
    title = note.title ?? ''; text = note.text;
  }
  async function remove(note) {
    if (removing.includes(note.id)) return;
    removing = [...removing, note.id];
    if (editing === note.id) editing = null;
    try {
      await autosave.remove({type:'noteDelete', id:noteSessionId(note, sessionId), noteId:note.id});
      notes = notes.filter(n => n.id !== note.id);
    } catch (error) { status = error.message; }
    finally { removing = removing.filter(id => id !== note.id); }
  }
</script>
<svelte:window onkeydown={(event) => { if (open && event.key === 'Escape') { event.stopPropagation(); close(); } }} />
{#if open}
  {#if minimized}
    <button class="fixed right-3 top-[60px] z-20 flex items-center gap-2 rounded-full border border-neutral-800 bg-neutral-900 py-2 pl-3 pr-3.5 text-sm shadow-xl" onclick={() => minimized = false}>
      <Icon name="notes" class="size-4" /> Заметки <span class="rounded-full bg-neutral-100 px-1.5 text-[10px] font-semibold text-neutral-950">{notes.length}</span>
    </button>
  {:else}
    <section aria-label="Заметки" class="fixed inset-x-3 top-[60px] z-20 flex h-[50dvh] flex-col overflow-hidden rounded-2xl border border-neutral-800 bg-neutral-950 shadow-2xl shadow-black/60 sm:left-auto sm:right-[52px] sm:h-[500px] sm:max-h-[calc(100dvh-72px)] sm:w-[360px]">
      <div class="flex shrink-0 items-center gap-1 border-b border-neutral-900 py-2 pl-4 pr-2">
        <h2 class="flex-1 text-sm font-medium text-neutral-100">Заметки <span class="font-normal text-neutral-500">· {notes.length}</span></h2>
        <button class="icon-btn" aria-label="Новая заметка" onclick={add}><Icon name="plus" class="size-4" /></button>
        <button class="icon-btn" aria-label="Свернуть в пузырь" onclick={() => minimized = true}><Icon name="chevron" class="size-4" /></button>
        <button class="icon-btn" aria-label="Закрыть" onclick={close}><Icon name="close" class="size-4" /></button>
      </div>
      {#if loading && !notes.length}<p role="status" class="px-3 text-xs text-neutral-400">Обновляем заметки…</p>{/if}
      {#if saving || removing.length}<p role="status" class="px-3 text-xs text-neutral-400">{connected ? 'Сохраняем…' : 'Ждём подключения…'}</p>{/if}
      {#if status}<p class="px-3 text-sm text-red-400">{status} <button class="underline" onclick={() => { status = ''; autosave.flush(); }}>Повторить</button></p>{/if}
      <div class="max-h-[40%] shrink-0 overflow-y-auto py-1.5">
        {#each notes.filter(n => !removing.includes(n.id)) as note (note.id)}
          <div class="mx-2 flex items-center gap-2 rounded-xl px-3 py-2 {editing === note.id ? 'bg-neutral-900' : ''}">
            <button class="min-w-0 flex-1 text-left" onclick={() => openNote(note)}>
              <span class="block truncate text-sm font-medium text-neutral-200">{noteTitle(note)}</span>
              <span class="block truncate text-xs text-neutral-500">{secretary && note.session_name ? `${note.session_name} · ` : ''}{notePreview(note)}</span>
            </button>
            <button class="icon-btn shrink-0 text-neutral-500 hover:text-red-400" aria-label="Удалить заметку" onclick={() => remove(note)}><Icon name="trash" class="size-4" /></button>
          </div>
        {/each}
      </div>
      {#if editing}
        <div class="flex min-h-0 flex-1 flex-col gap-2 p-3">
          <input class="shrink-0 rounded-xl border border-neutral-800 bg-[#0a0a0a] p-3 text-sm font-medium text-neutral-100 outline-none" aria-label="Заголовок заметки" placeholder="Заголовок" maxlength="200" value={title} oninput={(event) => change('title', event)} />
          <textarea class="min-h-0 flex-1 resize-none rounded-xl border border-neutral-800 bg-[#0a0a0a] p-3 text-sm leading-relaxed text-neutral-200 outline-none" aria-label="Текст заметки" value={text} oninput={(event) => change('text', event)}></textarea>
        </div>
      {/if}
    </section>
  {/if}
{/if}
