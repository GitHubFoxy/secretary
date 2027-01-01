import { expect, test } from 'bun:test';
import { selectDraft, canCreate } from './thread-form.js';

const session = Object.freeze({ node_id: 'a', folder: '/project', harness: 'codex', model: 'm', reasoning: 'high' });
const nodes = [
  { id: 'a', online: false, home: '/home/a', harnesses: ['codex', 'claude'] },
  { id: 'b', online: true, home: '/home/b', harnesses: ['claude'] },
];

test('папка выбирается явно, настройки каждой машины живут только в этой форме', () => {
  const drafts = [];
  const select = id => selectDraft(drafts, session, nodes, id);
  for (const id of ['a', null, 'b']) {
    const draft = select(id);
    expect(draft.folder).toBe('');
    expect(draft.harness).toBe(id === 'b' ? 'claude' : 'codex');
    Object.assign(draft, { folder: '/' + id, harness: 'claude', model: 'model-' + id, reasoning: 'low' });
  }
  for (const id of [null, 'b', 'a']) {
    expect(select(id)).toEqual({ nodeId: id, folder: '/' + id, harness: 'claude', model: 'model-' + id, reasoning: 'low' });
  }
  expect(selectDraft([], session, nodes, 'a').folder).toBe('');
});

test('отзыв доступа блокирует отправку без перехода на Host, offline разрешён', () => {
  const draft = selectDraft([], session, nodes, 'a');
  for (const folder of ['', '  ', 'project', '~/project', '/a\0b']) {
    draft.folder = folder;
    expect(canCreate(draft, nodes)).toBe(false);
  }
  draft.folder = '/work';
  expect(canCreate(draft, nodes)).toBe(true);
  expect(canCreate(draft, [])).toBe(false);
  expect(canCreate(draft, [{ id: 'a', harnesses: ['claude'] }])).toBe(false);
  expect(draft.nodeId).toBe('a');
  expect(canCreate({ ...draft, nodeId: null }, [])).toBe(true);
});

test('явный Host отличается от машины текущего чата, пропавшая машина не заменяется', () => {
  expect(selectDraft([], session, nodes, undefined).nodeId).toBe('a');
  expect(selectDraft([], session, nodes, null).nodeId).toBeNull();
  const draft = selectDraft([], session, [], 'b');
  expect(draft.nodeId).toBe('b');
  draft.folder = '/work';
  expect(canCreate(draft, [])).toBe(false);
});

test('Windows: только абсолютная локальная папка на выбранной машине', () => {
  const machines = [...nodes, { ...nodes[0], id: 'win', platform: 'win32' }];
  const valid = (folder, nodeId = 'win') => canCreate({ folder, nodeId, harness: 'codex', platform: 'win32' }, machines);
  for (const folder of ['C:\\', 'd:/мой проект', 'C:\\Users\\demo']) {
    expect(valid(folder)).toBe(true);
    for (const id of [null, 'a', 'unknown']) expect(valid(folder, id)).toBe(false);
  }
  for (const folder of ['/work', '\\work', 'C:work', 'work', '\\\\host\\share', '//host/share',
    '\\\\?\\C:\\work', '\\\\.\\pipe\\name', 'C:/NUL.txt', 'D:\\aux\\a', 'C:/COM1', 'C:/demo.', 'C:/demo ', 'C:/demo /work', 'C:/a:b', 'C:/a\0b'])
    expect(valid(folder)).toBe(false);
});

test('отключение VM блокирует создание треда из открытой формы только для гостя', () => {
  const parent = {...nodes[0], vmState:'stopping'};
  const guest = {...parent, id:'a/vm', parentNodeId:'a', home:'/workspace'};
  const draft = selectDraft([], session, [parent, guest], guest.id);
  expect(canCreate(draft, [{...guest, vmState:'stopped'}])).toBe(true);
  expect(canCreate(draft, [parent, guest])).toBe(false);
  expect(canCreate({...draft, nodeId:parent.id}, [parent, guest])).toBe(true);
});
