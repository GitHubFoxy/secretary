import { expect, test } from 'bun:test';
import { groqAsr, groqModels } from './groq-media';
import { asrLimitBytes } from './cloud-pcm';

const fixture = 'synthetic-only';
const model = 'whisper-large-v3-turbo';
const packet = Buffer.alloc(480,7).toString('base64');
const headers = {'Content-Type':'application/json; charset=utf-8'};

test('both Whisper models upload exactly one Russian multipart WAV only on finish',async()=>{
  expect([...groqModels].sort()).toEqual(['whisper-large-v3','whisper-large-v3-turbo']);
  for (const id of groqModels) {
    const calls:Request[] = [];
    const input = groqAsr(id,fixture,async(url,init)=>{
      calls.push(new Request(url,init));
      const data = Buffer.from(JSON.stringify({text:'  Привет!  '}));
      return new Response(new ReadableStream({start(stream){
        for (const byte of data) stream.enqueue(Uint8Array.of(byte));
        stream.close();
      }}),{headers});
    });
    await input.ready;
    input.audio(packet);
    input.audio('AQI=');
    expect(calls).toHaveLength(0);
    const result = input.finish();
    expect(()=>input.audio(packet)).toThrow();
    await expect(input.finish()).rejects.toThrow();
    expect(await result).toBe('Привет!');
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(call.redirect).toBe('error');
    expect(call.method).toBe('POST');
    expect(call.headers.get('authorization')).toBe('Bearer '+fixture);
    // Bun normalizes the parsed MIME type to audio/x-wav. Check the actual wire header.
    expect(await call.clone().text()).toContain('Content-Type: audio/wav\r\n\r\nRIFF');
    const form = await call.formData();
    expect([...form.keys()].sort()).toEqual(['file','language','model','response_format']);
    expect(form.get('model')).toBe(id);
    expect(form.get('language')).toBe('ru');
    expect(form.get('response_format')).toBe('json');
    const file = form.get('file') as File;
    expect(file.name).toBe('speech.wav');
    const bytes = Buffer.from(await file.arrayBuffer());
    expect(bytes.toString('ascii',0,4)).toBe('RIFF');
    expect(bytes.readUInt32LE(4)).toBe(bytes.length-8);
    expect(bytes.toString('ascii',8,16)).toBe('WAVEfmt ');
    expect(bytes.readUInt32LE(16)).toBe(16);
    expect(bytes.readUInt16LE(20)).toBe(1);
    expect(bytes.readUInt16LE(22)).toBe(1);
    expect(bytes.readUInt32LE(24)).toBe(24000);
    expect(bytes.readUInt32LE(28)).toBe(48000);
    expect(bytes.readUInt16LE(32)).toBe(2);
    expect(bytes.readUInt16LE(34)).toBe(16);
    expect(bytes.toString('ascii',36,40)).toBe('data');
    expect(bytes.readUInt32LE(40)).toBe(482);
    expect(bytes.subarray(44)).toEqual(Buffer.concat([Buffer.alloc(480,7),Buffer.from([1,2])]));
  }
});

test('rejects invalid credentials, malformed PCM and duration overflow without partial uploads',async()=>{
  const sizes:number[] = [];
  const open = (id=model,key=fixture)=>groqAsr(id,key,async(_,init)=>{
    sizes.push(((init.body as FormData).get('file') as File).size);
    return Response.json({text:''});
  });
  expect(()=>open('whisper-1')).toThrow();
  for(const key of ['',' ','a\nb']) expect(()=>open(model,key)).toThrow();
  for(const bad of ['', 'AA==', 'AB==', 'AQI', '%%%', Buffer.alloc(48002).toString('base64')]){
    const input = open();
    input.audio(packet);
    expect(()=>input.audio(bad)).toThrow();
    await expect(input.finish()).rejects.toThrow();
  }
  for(const bytes of [0,478]){
    const input = open();
    if(bytes) input.audio(Buffer.alloc(bytes).toString('base64'));
    await expect(input.finish()).rejects.toThrow();
  }
  const second = Buffer.alloc(48000).toString('base64');
  for(const extra of [true,false]){
    const input = open();
    for(let i=0;i<60;i++) input.audio(second);
    if(extra){
      expect(()=>input.audio('AQI=')).toThrow();
      await expect(input.finish()).rejects.toThrow();
    } else expect(await input.finish()).toBe('');
  }
  expect(sizes).toEqual([asrLimitBytes+44]);
});

test('stop before finish, during upload and during body read suppresses late replies',async()=>{
  let called = false;
  const cancelled = groqAsr(model,fixture,async()=>{ called=true; return Response.json({text:'late'}); });
  cancelled.audio(packet);
  cancelled.stop();
  cancelled.stop();
  await expect(cancelled.finish()).rejects.toThrow();
  expect(called).toBe(false);

  const reply = Promise.withResolvers<Response>();
  let signal:AbortSignal|undefined;
  const input = groqAsr(model,fixture,(_,init)=>{ signal=init.signal!; return reply.promise; });
  input.audio(packet);
  const pending = input.finish();
  input.stop();
  expect(signal?.aborted).toBe(true);
  await expect(pending).rejects.toThrow();
  reply.resolve(Response.json({text:'late'}));

  let closed = false;
  const reading = groqAsr(model,fixture,async()=>new Response(new ReadableStream({
    cancel(){ closed=true; },
  }),{headers}));
  reading.audio(packet);
  const waiting = reading.finish();
  await Bun.sleep(0);
  reading.stop();
  await expect(waiting).rejects.toThrow();
  expect(closed).toBe(true);
});

test('redirects, rate limits, oversized or malformed responses and transport errors never retry or leak details',async()=>{
  for (const response of [
    Response.redirect('https://invalid.example/'),new Response(fixture,{status:429}),
    new Response(fixture,{status:401}),new Response('{"text":"unexpected"}'),
    new Response('{',{headers}),Response.json({error:fixture,text:'unexpected'}),
    Response.json({text:42}),Response.json({text:'x'.repeat(4001)}),
    new Response(' '.repeat(65536)+'{"text":"unexpected"}',{headers}),
    null,
  ]) {
    let calls=0;
    const input = groqAsr(model,fixture,async()=>{
      calls++;
      if(!response) throw Error(fixture);
      return response;
    });
    input.audio(packet);
    await expect(input.finish()).rejects.toThrow(/^Не удалось распознать речь через Groq$/);
    await expect(input.finish()).rejects.toThrow();
    expect(calls).toBe(1);
  }
});
