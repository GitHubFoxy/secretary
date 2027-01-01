import { expect, test } from 'bun:test';
import { Speech } from './speech';

test('озвучивает только текст агента по предложениям в порядке сообщений и останавливает очередь', async () => {
  const spoken: string[] = [], sent: any[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const speech = new Speech(message => sent.push(message), async (text, signal, send) => {
    spoken.push(text);
    if (text === 'Первая фраза.') await gate;
    if (!signal.aborted) send(text, 24000);
  });
  speech.start();
  speech.event({type:'assistant', message:{content:[{type:'text', text:'**Первая фраза.** Вторая фраза!'}, {type:'tool_use', name:'run', input:{command:'секрет'}}]}});
  speech.event({method:'item/completed', params:{item:{type:'commandExecution', text:'результат'}}});
  speech.event({method:'item/completed', params:{item:{type:'agentMessage', text:'Третья фраза.'}}});
  await Bun.sleep(0);
  expect(spoken).toEqual(['Первая фраза.']);
  release();
  speech.end(false);
  await Bun.sleep(0);
  expect(spoken).toEqual(['Первая фраза.', 'Вторая фраза!', 'Третья фраза.']);
  expect(sent.map(item => item.type)).toEqual(['speech_audio', 'speech_audio', 'speech_audio', 'speech_done']);

  speech.start();
  speech.event({type:'assistant', message:{content:[{type:'text', text:'Не озвучивать.'}]}});
  speech.stop();
  await Bun.sleep(0);
  expect(spoken).not.toContain('Не озвучивать.');
});

test('ACP озвучивает законченное предложение до финала, без повтора и утечки черновиков', async () => {
  const spoken: string[] = [];
  const speech = new Speech(() => {}, async text => { spoken.push(text); });
  const chunk = (text: string) => speech.event({method:'session/update', params:{update:{
    sessionUpdate:'agent_message_chunk', content:{type:'text', text}
  }}});
  speech.start();
  chunk('Первое предложение.');
  await Bun.sleep(0);
  expect(spoken).toEqual([]);
  chunk(' Второе');
  await Bun.sleep(0);
  expect(spoken).toEqual(['Первое предложение.']);
  chunk(' предложение.');
  speech.event({type:'opencode_result', text:'Первое предложение. Второе предложение.'});
  speech.end(false);
  await Bun.sleep(0);
  expect(spoken).toEqual(['Первое предложение.', 'Второе предложение.']);
  for (const text of ['NO_REPLY. Секрет', 'Ссылка https://example.com. Дальше', '```js\nкод. Секрет']) {
    speech.start();
    chunk(text);
    await Bun.sleep(0);
    speech.stop();
  }
  expect(spoken).toHaveLength(2);
});

test('запоздалый фрагмент синтеза не попадает в следующий звонок', async () => {
  const sent: object[] = [];
  let late!: () => void;
  const speech = new Speech(message => sent.push(message), async (_, __, send) => {
    late = () => send('старый звук', 24000);
  });
  speech.start();
  speech.event({type:'opencode_result', text:'Итог.'});
  await Bun.sleep(0);
  speech.start();
  late();
  expect(sent).toEqual([]);
});

test('Завершение звонка останавливает локальный синтез и очередь, не затрагивая следующий звонок',async()=>{
  const spoken:string[]=[];
  const old=new AbortController();
  const next=new AbortController();
  const started=Promise.withResolvers<AbortSignal>();
  const gate=Promise.withResolvers<void>();
  const speech=new Speech(()=>{},async(text,signal,_,choice)=>{
    expect(choice.engine).toBe('piper');
    spoken.push(text);
    started.resolve(signal);
    await gate.promise;
  });
  speech.start(true,old.signal);
  speech.event({type:'owner_reply',text:'Начало. Хвост.'});
  speech.end(false);
  const signal=await started.promise;
  old.abort();
  expect(signal.aborted).toBe(true);
  gate.resolve();
  await Bun.sleep(0);
  speech.start(true,old.signal);
  speech.event({type:'owner_reply',text:'Поздно.'});
  speech.start(true,next.signal);
  speech.event({type:'owner_reply',text:'Новый звонок.'});
  await Bun.sleep(0);
  expect(spoken).toEqual(['Начало.','Новый звонок.']);
});
