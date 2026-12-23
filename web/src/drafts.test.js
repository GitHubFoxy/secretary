import { expect, test } from 'bun:test';
import { createDrafts } from './drafts.js';

test('черновики синхронизируются между вкладками и сохраняются после переподключения', async () => {
  const store = new Map(), tabs = [], errors = [];
  let connected = true;
  function tab() {
    let selected = 1, text = '';
    const draft = createDrafts({
      selected: () => selected,
      setText: value => { text = value; },
      onError: error => errors.push(error),
      request: async command => {
        if (!connected) throw Object.assign(new Error('offline'), {disconnected:true});
        if (command.type === 'draft') return {text:store.get(command.id) || ''};
        store.set(command.id, command.text);
        for (const other of tabs) other.receive({type:'draftChanged', sessionId:command.id, from:command.from, text:command.text}, false);
        return {};
      },
    });
    tabs.push(draft);
    return {draft, text:() => text, select:id => { selected = id; draft.select(id); }};
  }
  const a = tab(), b = tab();
  a.draft.schedule('первый'); a.draft.save(1);
  await Promise.resolve();
  expect(b.text()).toBe('первый');
  connected = false; a.draft.schedule('без сети'); a.draft.save(1);
  await Promise.resolve();
  expect(a.draft.busy).toBe(true);
  expect(errors).toEqual([]);
  connected = true; a.draft.reconnect();
  await Promise.resolve();
  expect(b.text()).toBe('без сети');
  a.select(2); await Promise.resolve(); expect(a.text()).toBe('');
  a.select(1); await Promise.resolve(); expect(a.text()).toBe('без сети');
});

test('запоздалый draftChanged не отменяет локальный ввод и его сохранение', async () => {
  const requests = [];
  let text = 'следующее';
  const client = createDrafts({selected:()=>1, setText:t=>text=t, request:async c=>{ requests.push(c); return {}; }});
  client.schedule(text);
  client.receive({type:'draftChanged',sessionId:1,text:'старый',revision:1},false);
  client.save(1);
  await Promise.resolve();
  expect(text).toBe('следующее');
  expect(requests[0].text).toBe(text);
});

test('принятая версия исчезает и в сфокусированном поле, запоздалый ответ её не возвращает', async () => {
  let text = '', resolve;
  const client = createDrafts({selected:()=>1, setText:t=>text=t, request:()=>new Promise(r=>resolve=r)});
  const old = {type:'draftChanged',sessionId:1,text:'первый',revision:1,draftId:crypto.randomUUID()};
  client.receive(old,false);
  client.reconnect();
  client.receive({...old,revision:2,text:'',accepted:old.draftId},true);
  resolve(old);
  await Promise.resolve();
  client.receive(old,false);
  expect(text).toBe('');
});
