import { expect, test } from 'bun:test';
import { notePreview, noteSessionId, noteTitle, openedNote, shouldReloadNotes, createNoteAutosave } from './notes.js';

test('заголовок: поле title показывается в списке и в окне', () => {
  expect(noteTitle({ title: 'План', text: 'первая строка\nвторая' })).toBe('План');
});

test('заголовок: старые заметки без title показывают начало текста', () => {
  expect(noteTitle({ title: '', text: 'первая строка\nвторая' })).toBe('первая строка');
  expect(noteTitle({ text: 'первая строка\nвторая' })).toBe('первая строка');
  expect(noteTitle({ title: '   ', text: '  первая строка  \nвторая' })).toBe('первая строка');
});

test('заголовок: пустая заметка называется «Новая заметка»', () => {
  expect(noteTitle({ title: '', text: '' })).toBe('Новая заметка');
});

test('подзаголовок: при заголовке видно начало текста, иначе остаток', () => {
  expect(notePreview({ title: 'План', text: 'первая\nвторая' })).toBe('первая вторая');
  expect(notePreview({ title: '', text: 'первая\nвторая' })).toBe('вторая');
  expect(notePreview({ text: 'только одна строка' })).toBe('');
});

test('открытие и закрытие: отдельное окно показывает выбранную заметку', () => {
  const notes = [{ id: 'a', title: 'План', text: 'текст' }, { id: 'b', title: '', text: 'другая' }];
  expect(openedNote(notes, null)).toBeNull();
  expect(openedNote(notes, 'b')).toEqual({ id: 'b', title: '', text: 'другая' });
  // Закрытие окна возвращает к списку, удалённая заметка не открывается.
  expect(openedNote(notes, 'gone')).toBeNull();
});

test('вид «все заметки»: у Secretary Agent список обновляется при изменении в любой Session', () => {
  const changed = sessionId => ({ type: 'notesChanged', sessionId });
  expect(shouldReloadNotes(changed(2), 1, true)).toBe(true);
  expect(shouldReloadNotes(changed(1), 1, true)).toBe(true);
  expect(shouldReloadNotes(changed(2), 1, false)).toBe(false);
  expect(shouldReloadNotes(changed(2), 2, false)).toBe(true);
  expect(shouldReloadNotes({ type: 'message', sessionId: 2 }, 1, true)).toBe(false);
});

test('сохранение идёт в Session-владелицу заметки', () => {
  expect(noteSessionId({ id: 'a', session_id: 3 }, 1)).toBe(3);
  expect(noteSessionId({ id: 'a' }, 1)).toBe(1);
  expect(noteSessionId(null, 1)).toBe(1);
});

test('автосохранение удерживает владельца и снимок текста при смене Session', async () => {
  const sent = [];
  const autosave = createNoteAutosave({request: async command => sent.push(command), onError: () => {}, schedule: () => 1, cancel: () => {}});
  const first = {type:'noteSave', id:2, noteId:'a', text:'первая', title:''};
  autosave.change(first);
  first.id = 3; first.text = 'изменено';
  autosave.flush();
  autosave.change({type:'noteSave', id:4, noteId:'b', text:'вторая', title:''});
  autosave.flush();
  await Promise.resolve();
  expect(sent.map(({id,text}) => [id,text])).toEqual([[2,'первая'],[4,'вторая']]);
});

test('неудачное удаление сохраняет текст для повторного сохранения', async () => {
  const stored = new Map([['a', 'старый текст']]);
  let offline = true;
  const autosave = createNoteAutosave({request: async command => {
    if (offline) throw new Error('offline');
    if (command.type === 'noteDelete') stored.delete(command.noteId);
    else stored.set(command.noteId, command.text);
  }, onError: () => {}, schedule: () => 1, cancel: () => {}});
  autosave.change({type:'noteSave', id:2, noteId:'a', text:'новый текст'});
  await expect(autosave.remove({type:'noteDelete', id:2, noteId:'a'})).rejects.toThrow('offline');
  expect(autosave.overlay([{id:'a', text:stored.get('a')}], 2, false)[0].text).toBe('новый текст');
  offline = false;
  autosave.flush();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(stored.get('a')).toBe('новый текст');
  expect(autosave.busy('a')).toBe(false);
});

test('успешное удаление ожидает текущее сохранение и отменяет отложенное', async () => {
  const commands = [];
  let finish;
  const autosave = createNoteAutosave({request: command => {
    commands.push(command.type);
    if (command.type === 'noteSave') return new Promise(resolve => { finish = resolve; });
    return Promise.resolve();
  }, onError: () => {}, schedule: () => 1, cancel: () => {}});
  autosave.change({type:'noteSave', id:2, noteId:'a', text:'первый'});
  autosave.flush();
  autosave.change({type:'noteSave', id:2, noteId:'a', text:'второй'});
  const deleting = autosave.remove({type:'noteDelete', id:2, noteId:'a'});
  autosave.flush();
  expect(commands).toEqual(['noteSave']);
  finish();
  await deleting;
  autosave.flush();
  expect(commands).toEqual(['noteSave', 'noteDelete']);
  expect(autosave.busy('a')).toBe(false);
});

test('flush отправляет сохранение до последующей команды удаления', () => {
  const commands = [];
  const request = async command => { commands.push(command.type); };
  const autosave = createNoteAutosave({request, onError: () => {}, schedule: () => 1, cancel: () => {}});
  autosave.change({type:'noteSave', id:2, noteId:'a', text:'текст'});
  autosave.flush();
  request({type:'noteDelete', id:2, noteId:'a'});
  expect(commands).toEqual(['noteSave','noteDelete']);
});

test('ошибка сети сохраняет локальный текст при переключении и повторном чтении', async () => {
  let offline = true;
  const sent = [];
  const autosave = createNoteAutosave({request: async command => {
    sent.push(command);
    if (offline) throw new Error('offline');
  }, onError: () => {}, schedule: () => 1, cancel: () => {}});
  autosave.change({type:'noteSave', id:2, noteId:'a', text:'новый текст', title:''});
  autosave.flush();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(autosave.busy('a')).toBe(true);
  expect(autosave.overlay([{id:'a',text:'старый'}],2,false)[0].text).toBe('новый текст');
  offline = false;
  autosave.flush();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(sent).toHaveLength(2);
  expect(autosave.busy('a')).toBe(false);
});
