import {expect, test} from 'bun:test';
import {receiveMessage, mergeHistory} from './history.js';
import {retainCleanSend, failureKey, failureLabels, createCleanTimeline, cleanFailures, cleanMessages, isCleanMessage, cancellableRetries} from './clean-feed.js';

const row = (kind, fields = {}) => ({kind, cursor:1, cleanVisible:true, text:'Тест', ...fields});
const feed = (history, local = [], active = []) => cleanMessages(history, active, local, 1);

test('чистая лента не доверяет типу сообщения без метки Host и скрывает служебные строки', () => {
  for (const kind of ['user','agent','sudo','skill','secret','error','cancelled','uncertain']) {
    for (const cleanVisible of [undefined, false, 1, 'true'])
      expect(feed([row(kind,{cleanVisible})])).toEqual([]);
  }
  for (const kind of ['report','step','writing','thinking','steps','call','activity','progress','agent_preview','queued','switch','compaction','artifact','visual'])
    expect(feed([row(kind)])).toEqual([]);
  for (const fields of [{report:{}},{reportId:'id'},{reportText:'отчёт'},{system:true},{service:true},{progress:true}])
    expect(feed([row('agent', fields),row('user', fields)])).toEqual([]);
});

test('файлы доступны без текста, превью и подписи очереди не выводятся', () => {
  const attachment = {id:5, name:'список.pdf'};
  expect(feed([row('agent',{preview:{id:5},text:''})])).toEqual([]);
  const [user, answer] = feed([
    row('user',{files:[attachment],deliveryLabel:'В очереди'}),
    row('agent',{cursor:2,text:'',preview:{id:5},files:[attachment]}),
  ]);
  expect(user.images).toEqual([attachment]);
  expect(user.deliveryLabel).toBeUndefined();
  expect(answer.files).toEqual([attachment]);
  expect(answer.preview).toBeUndefined();
});

test('сохраняются только активные согласия и возможность отказа', () => {
  for (const kind of ['skill','sudo','secret']) {
    const offer = row(kind,{id:'a',reason:'Предложение'});
    const active = [{id:'a',reason:'Предложение'}];
    expect(feed([offer],[],active)[0]).toMatchObject({kind, id:'a',reason:'Предложение'});
    expect(feed([offer,{...offer,status:'rejected',cursor:2}],[],active)).toEqual([]);
  }
  expect(feed([row('secret',{id:'b'})])).toEqual([]);
});

test('подтверждение замещает локальную отправку по ID, одинаковый текст с другим ID остаётся', () => {
  const local = [{key:'a',kind:'preparing',cancellable:true}, {key:'b',kind:'voice'}];
  expect(feed([],local)[0]).toMatchObject({key:'a',cancellable:true,cleanLocal:true});
  const owner = row('user',{clientMessageId:'a'});
  const rows = feed([owner,{...owner,cursor:2},{...owner,cursor:3,clientMessageId:'b'}],local);
  expect(rows.map(m => [m.kind,m.key])).toEqual([['user','a'],['user','b']]);
  expect(feed([], [{kind:'voice',key:'c',speech:true}])).toEqual([]);
});

test('ошибка доставки компактна, локальные действия повтора и отмены сохранены', () => {
  const local = {kind:'preparing',key:'p',error:'Нет сети',canRetry:true};
  const rows = feed([row('error',{text:'служебные детали',clientMessageIds:['failed']})],[local]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({key:'p',canRetry:true,error:'Не удалось отправить сообщение.'});
});

test('отмена повтора доступна только для своей видимой отправки', () => {
  const own = feed([row('user',{clientMessageId:'a'})]);
  const retry = {clientMessageId:'a',id:10,retry:{expiresAt:100}};
  expect(cancellableRetries([retry],own)).toEqual([10]);
  expect(cancellableRetries([retry],own,{queueId:10})).toEqual([]);
  for (const fields of [{report:{}},{system:true},{delivering:true},{clientMessageId:'b'},{uncertain:true},{retry:null}])
    expect(cancellableRetries([{...retry,...fields}],own)).toEqual([]);
});

test('история, live и повторная загрузка дают одну ленту с шестью вложениями', () => {
  const files = Array.from({length:6}, (_, i) =>
    ({file:true,id:String(i),name:'файл.txt',size:10,type:'text/plain'}));
  const history = [
    row('report'), row('agent',{cursor:2,cleanVisible:false,text:'Обычный финал'}),
    row('agent',{cursor:3,progress:true}), row('error',{cursor:4}),
    row('agent',{cursor:5,text:'',files}), row('user',{cursor:6,clientMessageId:'ask'}),
  ];
  const page = history.filter(isCleanMessage);
  const live = [...history,...history].reduce((rows,m) => isCleanMessage(m) ? receiveMessage(rows,m) : rows, []);
  const reloaded = mergeHistory(live,page,6).messages;
  for (const events of [page,live,reloaded]) {
    const rows = feed(events,[{kind:'preparing',key:'ask'}]);
    expect(rows.map(m => m.kind)).toEqual(['agent','user']);
    expect(rows.flatMap(m => m.files ?? [])).toEqual(files);
  }
});

test('ошибка Host без ответа видна отдельно до закрытия, повтор WS не дублирует её', () => {
  const failure = row('error',{text:'База временно занята',clientMessageIds:['a']});
  const events = receiveMessage([failure],failure);
  expect(feed(events)).toEqual([]);
  expect(cleanFailures(events,new Set())).toEqual([failure]);
  expect(cleanFailures(events,new Set([failureKey(failure)]))).toEqual([]);
  for (const fields of [{clientMessageIds:[]},{cursor:undefined},{text:' '},{cleanVisible:false}])
    expect(cleanFailures([{...failure,...fields}],new Set())).toEqual([]);
});

test('отказ скрывает запрос до квитанции и при запоздалом обновлении согласий', () => {
  const active = [{id:'a'}];
  for (const kind of ['secret','skill','sudo']) {
    const request = row(kind,{id:'a'});
    const rejected = new Set([kind + ':a']);
    for (const snapshot of [active,[],active])
      expect(cleanMessages([request],snapshot,[],1,rejected)).toEqual([]);
    expect(feed([request,{...request,cursor:2,status:'rejected'}],[],active)).toEqual([]);
  }
});

test('серия отправок не показывает промежуточные подписи очереди', () => {
  const local = ['Передаётся…','В очереди · ожидает передачи'].map((deliveryLabel,i) =>
    ({kind:'user',key:String(i),deliveryLabel}));
  expect(feed([],local).map(m => m.deliveryLabel)).toEqual([undefined,undefined]);
});

test('запоздалое подтверждение заменяет отправку на месте перед ответом и согласием', () => {
  const timeline = createCleanTimeline(1);
  const local = [{kind:'preparing',key:'a'}, {kind:'preparing',key:'b'}];
  const history = [row('agent')];
  const render = () => cleanMessages(history, [], local, 1, new Set(), timeline);
  const keys = () => render().map(m => m.key);
  expect(keys()).toEqual(['1:1','a','b']);
  history.push(row('agent',{cursor:2}), row('skill',{id:'s',cursor:3}));
  const order = ['1:1','a','b','1:2','1:3'];
  expect(keys()).toEqual(order);
  for (const clientMessageId of ['b','a']) {
    history.push(row('user',{clientMessageId,cursor:history.length+1,files:[{id:clientMessageId}]}));
    local.pop();
    expect(keys()).toEqual(order);
  }
  expect(render()[1]).toMatchObject({kind:'user',images:[{id:'a'}]});
});

test('четыре сбоя различимы по видимым запросам, закрытие не скрывает новые', () => {
  const texts = ['Подведи итог','Без ответа','Контроль ошибки','Исключение исполнителя'];
  const own = texts.map((text,i) => row('user',{cursor:i+1,text,clientMessageId:'ask'+i}));
  const failures = own.map((m,i) => row('error',{cursor:i+5,clientMessageIds:[m.clientMessageId],
    text:i<2 ? 'Ответ не отправлен в чат' : 'Не удалось получить ответ'}));
  const history = [...own,...failures];
  const labels = failureLabels(feed(history));
  const visible = cleanFailures(history,new Set());
  expect(visible.map(m => labels.get(m.clientMessageIds[0]))).toEqual(texts.toReversed());
  const closed = new Set(visible.map(failureKey));
  const next = {...failures[0],cursor:9};
  expect(cleanFailures([...history,next],closed)).toEqual([next]);
});

test('подписи не берут скрытый контекст, метаданные, пути или чужой текст', () => {
  const request = row('user',{text:'Составь список\nСКРЫТО',clientMessageId:'a'});
  expect(failureLabels([request]).get('a')).toBe('Составь список');
  for (const fields of [{kind:'agent'},{cleanVisible:false},{report:true},{kind:'cancelled'},
      {text:'[Голосовое 00:03]'},{text:'https://test.invalid'},{text:'/tmp/test'},{text:'1234567890'},
      {images:[{video:true}]},{text:'',files:[{name:'секрет'}]}])
    expect(failureLabels([{...request,...fields}]).size).toBe(0);
  expect(failureLabels([{...request,text:'длинная строка '.repeat(5)}]).get('a')).toHaveLength(44);
});

test('закрытие ошибки переживает перезагрузку только на этом Host и в этом профиле', async () => {
  const {failureDismissals} = await import('./clean-feed.js');
  const data = new Map();
  const storage = {getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
  const open = (host='host',profile='a')=>failureDismissals(host,profile,storage);
  const a = row('error',{cursor:5,text:'Сбой',clientMessageIds:['one']});
  const b = {...a,cursor:6};
  const c = {...a,clientMessageIds:['two']};
  open().close([a]);
  expect(cleanFailures([a,b,c],open().closed)).toEqual([c,b]);
  expect(cleanFailures([a],open('other').closed)).toEqual([a]);
  expect(cleanFailures([a],open('host','b').closed)).toEqual([a]);
  open().close([b,c]);
  expect(cleanFailures([a,b,c],open().closed)).toEqual([]);
  expect(JSON.stringify([...data])).not.toContain('Сбой');
});

test('ACK до истории переживает другой чат и разрыв связи только у основного чата',()=>{
  expect(retainCleanSend(1,2,true,true)).toBe(true);
  expect(retainCleanSend(1,1,true,false)).toBe(true);
  expect(retainCleanSend(1,1,true,true)).toBe(false);
  expect(retainCleanSend(2,1,true,true)).toBe(false);
  expect(retainCleanSend(1,2,false,true)).toBe(false);
});

test('возврат в чат не закрепляет серию перед ещё не загруженной историей', () => {
  const local = ['a','b','c'].map(key => ({kind:'preparing',key,text:key}));
  const history = [row('user',{clientMessageId:'old'}), row('agent',{cursor:2})];
  const order = ['old','1:2','a','b','c'];
  expect(feed(history,local).map(m => m.key)).toEqual(order);
  const timeline = createCleanTimeline(1);
  const render = loaded => cleanMessages(loaded ? history : [], [], local, 1, new Set(), timeline, loaded).map(m => m.key);
  const loading = render(false);
  expect(render(true)).toEqual(order);
  expect(loading).toEqual([]);
  for (const item of local) item.kind = 'user';
  expect(render(true)).toEqual(order);
  for (const clientMessageId of ['a','b','c']) {
    const echo = row('user',{clientMessageId,cursor:history.length+1});
    history.push(echo,echo);
    expect(render(true)).toEqual(order);
    local.shift();
    expect(render(true)).toEqual(order);
  }
});

test('виджет Host остаётся рядом с ответом один раз после загрузки истории', () => {
  const visual = {kind:'visual',cursor:2,cleanVisible:true,title:'Сравнение',html:'<button>Выбрать</button>'};
  for (const fields of [{cleanVisible:false},{service:true},{report:true},{system:true},{html:''}])
    expect(feed([{...visual,...fields}])).toEqual([]);
  expect(feed([visual,visual,row('agent',{cursor:3})]).map(m=>m.kind)).toEqual(['visual','agent']);
  expect(feed([visual])[0]).toMatchObject({...visual,key:'1:2'});
});

test('ACK оставляет одну строку владельца, настоящее Ок приходит только от модели', () => {
  for (const fields of [{kind:'preparing'}, {kind:'voice'}, {kind:'user',images:[{name:'photo.png'}]}]) {
    const local = {...fields,key:'a',acknowledged:true};
    const user = row('user',{clientMessageId:'a'});
    expect(feed([], [local])).toMatchObject([local]);
    expect(feed([user,user],[local]).map(m=>m.kind)).toEqual(['user']);
    const reply = row('agent',{cursor:2,text:'Ок'});
    expect(feed([user,reply],[local]).map(m=>m.text)).toEqual(['Тест','Ок']);
    expect(feed([], [{...local,error:true}])[0].error).toBe('Не удалось отправить сообщение.');
  }
});

test('текст и голос сохраняют порядок после возврата и подтверждений', () => {
  const old = {kind:'agent', text:'old', cursor:10, cleanVisible:true};
  const text = {kind:'preparing', text:'A', key:'A', localOrder:1, afterCursor:10};
  const voice = {kind:'voice', text:'B', key:'B', localOrder:2, afterCursor:10};
  const echo = (text,cursor) => ({kind:'user',cleanVisible:true,text,clientMessageId:text,cursor});
  const show = (timeline, history, local) => cleanMessages(history, [], local, 1, new Set(), timeline).map(m => m.text);
  const initial = createCleanTimeline(1);
  expect(show(initial,[old],[text])).toEqual(['old','A']);
  expect(show(initial,[old],[voice,text])).toEqual(['old','A','B']);
  expect(show(createCleanTimeline(1),[old,echo('A',11)],[voice])).toEqual(['old','A','B']);
  const back = createCleanTimeline(1);
  expect(show(back,[old],[voice,text])).toEqual(['old','A','B']);
  expect(show(back,[old,echo('A',11)],[voice])).toEqual(['old','A','B']);
  expect(show(back,[old,echo('A',11),echo('B',12)],[])).toEqual(['old','A','B']);
  expect(show(createCleanTimeline(1),[old],[{...voice,localOrder:1},{...text,localOrder:2}])).toEqual(['old','B','A']);
});

for (const failedKind of ['preparing', 'voice']) {
  for (const failedFirst of [true, false]) {
    test(`возврат после частичного ACK · ошибка ${failedKind} в ${failedFirst ? 'первой' : 'второй'} отправке`, () => {
      const timeline = createCleanTimeline();
      const old = row('agent', {cursor:10, text:'old'});
      const attachment = {kind:'preparing', images:[{name:'test.png'}]};
      const voice = {kind:'voice', afterCursor:10};
      const failed = {...(failedKind === 'voice' ? voice : attachment), key:'failed', error:'Ошибка', localOrder:failedFirst ? 1 : 2};
      const ok = {...(failedKind === 'voice' ? attachment : voice), key:'ok', localOrder:failedFirst ? 2 : 1};
      const local = failedKind === 'voice' ? [failed,ok] : [ok,failed];
      const order = ['1:10', ...(failedFirst ? ['failed','ok'] : ['ok','failed'])];
      const show = (history, items, loaded = true) =>
        cleanMessages(history, [], items, 1, new Set(), timeline, loaded).map(m => m.key);
      expect(show([old], local)).toEqual(order);
      expect(show([], [], false)).toEqual([]);
      const history = [old, row('user',{cursor:11,clientMessageId:'ok'})];
      expect(show(history, [failed])).toEqual(order);
      expect(show(history, [{...failed, error:''}])).toEqual(order);
      expect(show([...history, row('user',{cursor:12,clientMessageId:'failed'})], [])).toEqual(order);
    });
  }
}

test('preview_html требует метку Host и не дублируется в истории', () => {
  const card = row('artifact',{id:crypto.randomUUID(),title:'Документ',version:2});
  const rows = feed([card,card]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({kind:'artifact',id:card.id,title:card.title,version:2});
  for (const extra of [{cleanVisible:false},{system:true},{reportId:'id'},{title:''},{version:0},{id:''}])
    expect(feed([{...card,...extra}])).toEqual([]);
});
