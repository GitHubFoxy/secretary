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
export function createNoteAutosave({request, onError, schedule = setTimeout, cancel = clearTimeout}) {
  let pending = null, timer = null;
  const writing = new Map();
  function flush() {
    if (timer !== null) cancel(timer);
    timer = null;
    const command = pending;
    pending = null;
    if (!command) return;
    let task;
    try { task = Promise.resolve(request(command)); }
    catch (error) { onError(error); return; }
    writing.set(command.noteId, task);
    task.catch(onError).finally(() => {
      if (writing.get(command.noteId) === task) writing.delete(command.noteId);
    });
  }
  return {
    change(command) {
      if (pending && pending.noteId !== command.noteId) flush();
      if (timer !== null) cancel(timer);
      pending = {...command};
      timer = schedule(flush, 500);
    },
    flush,
    discard(noteId) {
      if (pending?.noteId !== noteId) return;
      if (timer !== null) cancel(timer);
      timer = null; pending = null;
    },
    busy(noteId) { return pending?.noteId === noteId || writing.has(noteId); },
  };
}
