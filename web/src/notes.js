// Чистая логика заметок без Svelte: заголовки, подзаголовки, область видимости.
// Используется в Notes.svelte и покрыта тестами в notes.test.js.

export function noteTitle(note) {
  const title = note.title?.trim();
  if (title) return title;
  return note.text.split('\n')[0]?.trim() || 'Новая заметка';
}

export function notePreview(note) {
  const lines = note.text.split('\n');
  if (note.title?.trim()) return lines.join(' ').trim();
  return lines.slice(1).join(' ').trim();
}

// Заметка, открытая в отдельном окне поверх списка; null — открыт только список.
export function openedNote(notes, openedId) {
  if (!openedId) return null;
  return notes.find(note => note.id === openedId) ?? null;
}

// Когда выбран Secretary Agent, видны заметки всех Session,
// поэтому список перезагружается при изменении заметок любой Session.
export function shouldReloadNotes(message, selectedId, secretaryView) {
  return message?.type === 'notesChanged' && (secretaryView || message.sessionId === selectedId);
}

// Сохранение и удаление идут в Session-владелицу, а не в выбранную.
export function noteSessionId(note, fallbackId) {
  return note?.session_id ?? fallbackId;
}

// Capture the complete write when editing, not when the debounce expires:
// selection and the list of notes may change before the request is sent.
export function createNoteAutosave({request, onError, onBusy = () => {}, schedule = setTimeout, cancel = clearTimeout}) {
  const pending = new Map(), writing = new Map(), deleting = new Set();
  let timer = null;
  const changed = () => onBusy(pending.size > 0 || writing.size > 0);
  function flush() {
    if (timer !== null) cancel(timer);
    timer = null;
    for (const [id, command] of pending) {
      if (writing.has(id) || deleting.has(id)) continue;
      let task;
      try { task = Promise.resolve(request(command)); }
      catch (error) { onError(error); continue; }
      writing.set(id, task);
      task.then(() => {
        if (pending.get(id) === command) pending.delete(id);
      }, onError).finally(() => {
        writing.delete(id);
        changed();
        // Send a newer local edit only after the previous write has settled.
        if (pending.has(id) && pending.get(id) !== command) flush();
      });
    }
    changed();
  }
  return {
    change(command) {
      if (timer !== null) cancel(timer);
      pending.set(command.noteId, {...command});
      timer = schedule(flush, 500);
      changed();
    },
    flush,
    async remove(command) {
      const id = command.noteId;
      if (deleting.has(id)) return;
      deleting.add(id);
      const snapshot = pending.get(id);
      try {
        await writing.get(id)?.catch(() => {});
        await request(command);
        if (pending.get(id) === snapshot) pending.delete(id);
      } finally {
        deleting.delete(id);
        changed();
        if (pending.has(id) && pending.get(id) !== snapshot) flush();
      }
    },
    busy(noteId) { return pending.has(noteId) || writing.has(noteId); },
    overlay(notes, sessionId, all) {
      const byId = new Map(notes.map(note => [note.id,note]));
      for (const [id, command] of pending) {
        if (!all && command.id !== sessionId) continue;
        byId.set(id, {...byId.get(id), id, session_id:command.id, text:command.text, title:command.title});
      }
      return [...byId.values()];
    },
  };
}
