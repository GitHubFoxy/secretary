import {test,expect} from 'bun:test';
import {CallHandoff} from './call-handoff';
import {LiveBridge} from './live-bridge';

test('согласие действует на одну реплику, прерывание сохраняет отклонённое, закрытие исключает поздние ответы',()=>{
  const events:any[]=[],sent:string[]=[],spoken:string[]=[],rejected:string[]=[];
  const h=new CallHandoff(e=>events.push(e),text=>sent.push(text),text=>spoken.push(text),'TTS');
  const allow=(token:string,action:string)=>h.decide({token,action,task:0,text:'подмена'});
  h.request('Первое','a',()=>rejected.push('a'));
  const old=events.at(-1).token;
  h.interrupt();
  expect(()=>allow(old,'handoff')).toThrow();
  expect(rejected).toEqual(['a']);
  h.request('Второе','b',()=>rejected.push('b'));
  const current=events.at(-1).token;
  allow(current,'handoff');
  expect(()=>allow(current,'handoff')).toThrow();
  expect(sent).toEqual(['Второе']);
  h.result('Пароль 1234','b');
  expect(JSON.stringify(events)).not.toContain('1234');
  h.result('Ответ','b');
  const result=events.at(-1).token;
  expect(()=>allow(result,'handoff')).toThrow();
  h.close();
  expect(()=>allow(result,'speak')).toThrow();
  h.result('Поздний','b');
  expect(JSON.stringify(events)).not.toContain('Поздний');
  expect(spoken).toEqual([]);
});

test('Live с Sessions запрашивает согласие, привязывает озвучку к вызову и отзывает устаревшие карточки',()=>{
  const events:any[]=[],sent:any[]=[],wire:any[]=[];
  const h=new CallHandoff(e=>events.push(e),(text,id)=>sent.push({text,id}),(text,id)=>live.readResult(id,text),'Live');
  const live=new LiveBridge({} as any,e=>wire.push(e),()=>{},()=>{},undefined,undefined,h);
  function ask(id:string) {
    live.receive({type:'session.input_transcript.delta',delta:'Поручи проверить версию React.'});
    live.receive({type:'session.delegation.created',requiresResult:true,delegation:{id,target:'client'}});
    return events.at(-1);
  }
  try {
    const offer=ask('one');
    expect(offer.action).toBe('handoff');
    expect(offer.handsFree).toBeUndefined();
    expect(sent).toHaveLength(0);
    h.decide({token:offer.token,action:'handoff',task:0,text:''});
    expect(sent).toHaveLength(1);
    live.offerResult(sent[0].id,'Готово');
    expect(wire).toHaveLength(0);
    h.decide({token:events.at(-1).token,action:'speak',task:0,text:''});
    expect(wire.at(-1)).toMatchObject({delegation_id:'one',content:'{"read_verbatim":"Готово"}'});
    const denied=ask('denied');
    h.decide({token:denied.token,action:'handoff',task:0,text:''});
    live.offerResult(sent[1].id,'Отказ');
    h.decide({token:events.at(-1).token,action:'reject',task:0,text:''});
    expect(wire.at(-1).delegation_id).toBe('denied');
    expect(JSON.stringify(wire)).not.toContain('Отказ');
    const before=events.length;
    live.offerResult(sent[1].id,'Поздний');
    expect(events.length).toBe(before);
    const second=ask('two');
    live.receive({type:'session.delegation.cancelled',delegation_id:'two'});
    expect(()=>h.decide({token:second.token,action:'handoff',task:0,text:''})).toThrow();
    expect(sent).toHaveLength(2);
  } finally {live.close();h.close();}
});
