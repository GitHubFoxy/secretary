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

test('два клиента: отправка до таймера, затем новый ввод того же текста до подтверждения', async () => {
  const clients = [], writes = [];
  let server = {revision:0, text:'', draftId:'initial'};
  function client() {
    let text = '';
    const draft = createDrafts({
      selected:()=>1, setText:t=>text=t,
      request:async cmd => {
        if (cmd.type === 'draft') return server;
        writes.push(cmd.text);
        server = {revision:server.revision+1, text:cmd.text, draftId:cmd.draftId};
        for (const other of clients) other.receive({type:'draftChanged',sessionId:1,from:cmd.from,...server},false);
        return server;
      },
    });
    clients.push(draft);
    draft.reconnect(true);
    return {get text(){return text;}, type(value){text=value; draft.schedule(text);}, send(){text=''; return draft.take(1);}, draft};
  }
  const desktop = client(), phone = client();
  await Promise.resolve();
  for (const [sender,reader] of [[desktop,phone],[phone,desktop]]) {
    sender.type('текст');
    const sent = sender.send();
    expect(reader.text).toBe('текст');
    sender.type('текст');
    server = {revision:server.revision+1, text:'', draftId:sent, accepted:sent};
    for (const tab of clients) tab.receive({type:'draftChanged',sessionId:1,...server},true);
    expect(reader.text).toBe('');
    expect(sender.text).toBe('текст');
    sender.draft.save(1);
    await Promise.resolve();
    expect(reader.text).toBe('текст');
    expect(server.draftId).not.toBe(sent);
  }
  expect(writes).toEqual(['текст','текст','текст','текст']);
});

test('отправка из офлайна сохраняет изменённую версию до повтора доставки', async () => {
  const commands = [];
  let online = true, text;
  const drafts = createDrafts({selected:()=>1, setText:t=>text=t, request:async cmd=>{
    commands.push(cmd);
    if (!online) throw Object.assign(Error(), {disconnected:true});
    return {text:cmd.text ?? 'старый',revision:cmd.text ? 2 : 1,draftId:cmd.draftId ?? 'old'};
  }});
  drafts.reconnect(true);
  await Promise.resolve();
  online = false;
  drafts.schedule('обновлённый');
  const draftId = drafts.take(1);
  await Promise.resolve();
  online = true;
  text = '';
  drafts.reconnect(true);
  await Promise.resolve();
  expect(commands.at(-1)).toMatchObject({type:'draftSave',text:'обновлённый',draftId,retryRevision:undefined});
  expect(text).toBe('');
  expect(drafts.busy).toBe(false);
});

test('после пропавшего ACK новое изменение офлайн не считается повтором старой записи', async () => {
  let text, online = true, count = 0;
  const drafts = createDrafts({selected:()=>1, setText:t=>text=t, request:async cmd=>{
    if (cmd.type === 'draft') return {text:'',revision:0,draftId:'initial'};
    if (++count === 1) throw Object.assign(Error(), {disconnected:true,dispatched:true});
    if (!online) throw Object.assign(Error(), {disconnected:true});
    return cmd.retryRevision === undefined
      ? {text:cmd.text,revision:2,draftId:cmd.draftId}
      : {text:'А',revision:1,draftId:'old',unchanged:true};
  }});
  drafts.reconnect(true);
  await Promise.resolve();
  drafts.schedule('А'); drafts.save(1);
  await Promise.resolve();
  online = false;
  drafts.schedule(text = 'АБ'); drafts.save(1);
  await Promise.resolve();
  online = true;
  drafts.reconnect(true);
  await Promise.resolve();
  expect(count).toBe(3);
  expect(text).toBe('АБ');
});

test('возврат к исходному тексту после отправки промежуточного изменения создаёт новую версию', async () => {
  const commands = [];
  const first = {draftId:'initial',text:'А',revision:0};
  const drafts = createDrafts({selected:()=>1, setText:()=>{}, request:async cmd=>{
    if (cmd.type === 'draft') return first;
    commands.push(cmd);
    if (cmd.text === 'АБ') throw Object.assign(Error(), {disconnected:true, dispatched:true});
    return {...cmd,revision:2};
  }});
  drafts.reconnect(true);
  await Promise.resolve();
  drafts.schedule('АБ');
  drafts.schedule('А');
  drafts.save(1);
  await Promise.resolve();
  expect(commands[0].draftId).toBe(first.draftId);
  drafts.schedule('АБ');
  drafts.save(1);
  await Promise.resolve();
  drafts.schedule('А');
  const id = drafts.take(1);
  await Promise.resolve();
  expect(id).not.toBe(first.draftId);
  expect(commands[2]).toMatchObject({draftId:id,text:'А',retryRevision:undefined});
});

test('правка без соединения не отменяет приём исходной версии на другом устройстве', async () => {
  for (const draftId of ['initial',crypto.randomUUID()]) {
    const original = {text:'А',draftId,revision:1};
    let text, online = true;
    const client = createDrafts({selected:()=>1,setText:value=>text=value,request:async cmd=>{
      if (!online) throw Object.assign(Error(), {disconnected:true});
      if (cmd.type === 'draft') return original;
      return cmd.draftId === draftId ? {...original,revision:2,text:'',unchanged:true} : {...cmd,revision:3};
    }});
    client.reconnect(true);
    await Promise.resolve();
    online = false;
    client.schedule(text = 'АБ'); client.save(1);
    await Promise.resolve();
    client.schedule(text = 'А'); client.save(1);
    await Promise.resolve();
    online = true;
    client.reconnect(true);
    await Promise.resolve();
    expect(text).toBe('');
  }
});

test('после blur применяется последняя удалённая версия, пока нет нового ввода', async () => {
  let text = 'первый';
  const client = createDrafts({selected:()=>1, setText:t=>text=t, request:async()=>({})});
  const edit = revision => ({type:'draftChanged',sessionId:1,text:String(revision),revision,draftId:String(revision)});
  client.receive(edit(2), true);
  client.receive(edit(3), true);
  client.receive(edit(2), true);
  expect(text).toBe('первый');
  client.blur();
  expect(text).toBe('3');
  client.receive(edit(4), true);
  client.schedule(text = 'локальный');
  client.save(1);
  await Promise.resolve();
  client.blur();
  expect(text).toBe('локальный');
  client.receive(edit(5), true);
  client.receive({...edit(6),text:'',accepted:'5'}, true);
  client.blur();
  expect(text).toBe('');
});

test('личная команда после переподключения сохраняет версию префикса, но не чужой черновик', async()=>{
  const requests=[];
  const base={text:'  Сразу обновляй',draftId:crypto.randomUUID(),revision:2};
  let text='';
  const drafts=createDrafts({selected:()=>1,setText:value=>text=value,onError:message=>{throw Error(message);},
    request:async cmd=>{
      requests.push(cmd);
      return cmd.type==='draft' ? base : {localOnly:true};
    }});
  drafts.reconnect(true);
  await Bun.sleep(0);
  text+=', запомни это';
  drafts.schedule(text);
  drafts.save(1);
  await Bun.sleep(0);
  drafts.receive({type:'draftChanged',sessionId:1,text:'Другой текст',revision:3,draftId:crypto.randomUUID()},false);
  drafts.reconnect(true);
  await Bun.sleep(0);
  expect(text).toContain('запомни это');
  expect(requests.at(-1).previousDraft).toEqual({draftId:base.draftId,revision:2});
  drafts.take(1);
  await Bun.sleep(0);
  expect(drafts.busy).toBe(false);
});

test('личная команда сразу после reconnect передаёт версию до очистки поля',async()=>{
  const base={text:'Сразу обновляй',draftId:crypto.randomUUID(),revision:2};
  let write;
  const drafts=createDrafts({selected:()=>1,setText(){},request:async cmd=>{
    if(cmd.type==='draft') return base;
    write=cmd;
    return {localOnly:true};
  }});
  drafts.reconnect(true);
  await Bun.sleep(0);
  drafts.schedule(base.text+', запомни это');
  drafts.take(1);
  expect(write.previousDraft).toEqual({draftId:base.draftId,revision:2});
});

test('поздняя ошибка загрузки или сохранения черновика не попадает в другой чат', async () => {
  let selected = 1;
  const errors = [];
  const drafts = createDrafts({
    selected: () => selected,
    onError: message => errors.push(message),
    request: async () => { throw Error('отказ'); },
  });
  drafts.select(1);
  drafts.schedule('текст');
  drafts.save(1);
  selected = 2;
  await Promise.resolve();
  expect(errors).toEqual([]);
  expect(drafts.busy).toBe(true);
});
