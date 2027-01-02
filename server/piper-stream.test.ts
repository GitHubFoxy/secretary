import {expect,test} from 'bun:test';
import {chmodSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('Оба маршрута передают одинаковый PCM до выхода Piper, переживают паузу и не повторяют начало',async()=>{
  const home=mkdtempSync(join(tmpdir(),'piper-stream-'));
  try {
    const root=home+'/.secretary/tts/';
    const bin=root+'piper/piper';
    await Bun.write(bin,`#!${process.execPath}
const text=await Bun.stdin.text();
if(text!=='2026-12-30 1. Разминка.\\nБег 2.5 км.\\nЗаминка.\\n') process.exit(2);
const pcm=Buffer.alloc(4410);
for(let i=0;i<2205;i++) pcm.writeInt16LE(i*10,2*i);
process.stdout.write(pcm.subarray(0,2001));
const gate=process.env.HOME+'/continue';
const deadline=Date.now()+4000;
while(!await Bun.file(gate).exists()){if(Date.now()>deadline) process.exit(3);await Bun.sleep(5);}
process.stdout.write(pcm.subarray(2001));
`);
    chmodSync(bin,0o700);
    for(const suffix of ['', '.json']) await Bun.write(root+'ru_RU-dmitri-medium.onnx'+suffix,'fixture');
    const child=Bun.spawn([process.execPath,'-e',String.raw`
      import {conversation} from './call-conversation';
      import {piperReport} from './speech';
      import assert from 'node:assert/strict';
      import {unlinkSync} from 'node:fs';
      const text='2026-12-30 1. Разминка. Бег 2.5 км. Заминка.';
      const gate=process.env.HOME+'/continue';
      const calls={requireActive:()=>({lifetime:new AbortController()}),target:()=>({})};
      const sessions={get:()=>({send:(_t,_a,{speechTarget:target})=>target.localReply(text)})};
      const reference=Buffer.alloc(4800);
      for(let i=0;i<2400;i++) reference.writeInt16LE(Math.round(Math.min(i*22050/24000,2204)*10),2*i);
      for(const mode of ['fast','ordinary','cancel']){
        const first=Promise.withResolvers(), end=Promise.withResolvers();
        const audio=[], events=[];
        let finished;
        const link=conversation(calls,sessions,{id:1,callId:'c',streamId:'s'},e=>{
          events.push(e.kind);
          if(e.kind==='secretaryAudio'){audio.push(Buffer.from(e.audio,'base64'));first.resolve();}
          if(e.kind==='secretaryEnd') end.resolve();
          if(e.kind==='task') process.exit(2);
        },(phrase,signal)=>finished=piperReport(phrase,signal));
        if(mode==='ordinary') link.submit('Вопрос','id');
        else link.reply(text,'id');
        await first.promise;
        assert(Buffer.concat(audio).length<reference.length);
        if(mode==='cancel'){
          link.interrupt('id');
          const count=events.length;
          await assert.rejects(finished);
          assert.equal(events.length,count);
        }else{
          if(mode==='fast') await Bun.sleep(775);
          assert(!events.includes('secretaryEnd'));
          await Bun.write(gate,'ok');
          await end.promise;
          assert.deepEqual(Buffer.concat(audio),reference);
          assert.deepEqual(await finished,reference);
          assert.equal(events.filter(x=>x==='secretaryEnd').length,1);
          unlinkSync(gate);
        }
        link.close();
      }
    `],{cwd:import.meta.dir,env:{HOME:home},stderr:'inherit',timeout:6000});
    expect(await child.exited).toBe(0);
  } finally { rmSync(home,{recursive:true,force:true}); }
},8000);
