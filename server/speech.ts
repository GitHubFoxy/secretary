import { access, constants } from 'node:fs/promises';
import { speechAnswer, visibleAnswer } from './chat';
import https from 'node:https';
import { join } from 'node:path';
import { secretaryFolder } from './config';
import { listMarker, speechText, splitSentences } from './speech-text';

const settingsFile = join(secretaryFolder, 'tts-engine');
const keyFile = join(secretaryFolder, 'inworld-key');
const piperFolder = join(secretaryFolder, 'tts');
const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
type Engine = 'inworld' | 'piper';

export async function ttsEngine(): Promise<Engine> {
  const file = Bun.file(settingsFile);
  const value = await file.exists() ? (await file.text()).trim() : 'inworld';
  if (value !== 'inworld' && value !== 'piper') throw new Error('Неизвестный движок синтеза речи');
  return value;
}
async function available(engine: Engine) {
  try {
    if (engine === 'inworld') return !!(await Bun.file(keyFile).text()).trim();
    await access(join(piperFolder, 'piper/piper'), constants.X_OK);
    await access(join(piperFolder, voices.piper[0].id + '.onnx'), constants.R_OK);
    await access(join(piperFolder, voices.piper[0].id + '.onnx.json'), constants.R_OK);
    return true;
  } catch { return false; }
}

const voices = {
  inworld: [{id:'Timofey', label:'Тимофей'}, {id:'Alyona', label:'Алёна'}],
  piper: [{id:'ru_RU-dmitri-medium', label:'Дмитрий'}],
};
export const inworldVoices = voices.inworld.map(v => v.id);
const voiceFile = (engine: Engine) => join(secretaryFolder, 'tts-voice-' + engine);

async function selection() {
  const engine = await ttsEngine();
  const file = Bun.file(voiceFile(engine));
  const saved = await file.exists() ? (await file.text()).trim() : '';
  const voice = voices[engine].find(v => v.id === saved) ?? voices[engine][0];
  return {engine, voice:voice.id};
}

export async function ttsOptions() {
  const {engine:selected, voice} = await selection();
  const piper = await available('piper');
  return {selected, voice, options: [
    {id:'piper', label:'Piper', available:piper, voices:piper ? voices.piper : []},
    {id:'inworld', label:'Inworld', available:await available('inworld'), voices:voices.inworld},
  ]};
}

export async function setTtsVoice(id: string) {
  const engine = await ttsEngine();
  if (!voices[engine].some(v => v.id === id) || !await available(engine)) throw new Error('Голос недоступен');
  await Bun.write(voiceFile(engine), id);
}

export async function setTtsEngine(value: string) {
  if (value !== 'inworld' && value !== 'piper') throw new Error('Неизвестный движок синтеза речи');
  if (!await available(value)) throw new Error('Голос недоступен');
  await Bun.write(settingsFile, value);
}

async function inworld(path: string, body?: object, signal?: AbortSignal) {
  const key = (await Bun.file(keyFile).text()).trim();
  return new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = https.request({hostname:'api.inworld.ai', path, method:body ? 'POST' : 'GET', agent, signal,
      headers:{Authorization:`Basic ${key}`, ...(body ? {'Content-Type':'application/json'} : {})}}, resolve);
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
class InworldLimit extends Error {
  constructor() { super('Исчерпан лимит запросов Inworld (429). Попробуйте позже.'); }
}

function inworldError(status?: number) {
  return status === 429 ? new InworldLimit() : new Error(`Inworld: HTTP ${status}`);
}

let warming: Promise<void> | undefined;
export function warmSpeech() {
  warming = ttsEngine().then(async engine => {
    if (engine !== 'inworld') return;
    const response = await inworld('/tts/v1/voices?filter=language%3Dru');
    for await (const _ of response) {};
    if (response.statusCode !== 200) throw inworldError(response.statusCode);
  });
  warming.catch(error => console.error('Прогрев синтеза:', error));
  return warming;
}

type Selection = Awaited<ReturnType<typeof selection>>;

async function piper(text:string,signal:AbortSignal,voice:string,send:(pcm:Buffer)=>void) {
  const model = join(piperFolder, voice + '.onnx');
  if (!await available('piper')) throw new Error('Piper не установлен. Запустите scripts/install-tts.sh на Host');
  if (signal.aborted) return;
  const child = Bun.spawn([join(piperFolder, 'piper/piper'), '--model', model, '--output_raw'], {stdin:'pipe', stdout:'pipe', stderr:'pipe'});
  const abort = () => child.kill('SIGKILL');
  signal.addEventListener('abort', abort, {once:true});
  try {
    child.stdin.write(text + '\n'); child.stdin.end();
    const errors = new Response(child.stderr).text();
    for await (const chunk of child.stdout) { if (!signal.aborted) send(Buffer.from(chunk)); }
    const status = await child.exited;
    if (status && !signal.aborted) throw new Error((await errors).trim() || 'Ошибка Piper');
  } catch (error) {
    if (child.exitCode===null && !child.killed) abort();
    throw error;
  } finally { signal.removeEventListener('abort', abort); }
}

async function synthesize(text: string, signal: AbortSignal, send: (data: string, rate: number) => void, {engine, voice}: Selection) {
  if (signal.aborted) return;
  if (engine === 'piper') {
    return piper(text,signal,voice,pcm=>send(pcm.toString('base64'),22050));
  }
  const warmup = warming;
  warming = undefined;
  await warmup?.catch(error => { if (error instanceof InworldLimit) throw error; });
  if (signal.aborted) return;
  return speakInworld(voice, text, signal, data => send(data, 24000));
}

export async function speakInworld(voice: string, text: string, signal: AbortSignal, send: (data: string) => void) {
  const response = await inworld('/tts/v1/voice:stream', {text, voiceId:voice, modelId:'inworld-tts-2-flash', audioConfig:{audioEncoding:'LINEAR16', sampleRateHertz:24000}}, signal);
  if (response.statusCode !== 200) { response.resume(); throw inworldError(response.statusCode); }
  let buffer = '';
  const parse = (line: string) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (message.error?.code === 429) throw new InworldLimit();
    if (message.error) throw new Error(message.error.message || 'Ошибка Inworld');
    if (!message.result?.audioContent) return;
    let bytes = Buffer.from(message.result.audioContent, 'base64');
    if (bytes.subarray(0, 4).toString() === 'RIFF') bytes = bytes.subarray(44);
    if (bytes.length && !signal.aborted) send(bytes.toString('base64'));
  };
  for await (const chunk of response) {
    buffer += chunk.toString();
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) { parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
  }
  parse(buffer);
}

// A turn owns its synthesis queue, independently of the lifetime of the harness process.
export class Speech {
  private controller?: AbortController;
  private queue: Promise<Selection | void> = Promise.resolve();
  private prefix = '';
  private spoken = '';
  constructor(private publish: (message: object) => void, private speak = synthesize) {}
  stop() { this.controller?.abort(); this.controller = undefined; this.prefix = this.spoken = ''; }
  start(localOnly=false, lifetime?:AbortSignal) {
    this.stop();
    if (lifetime?.aborted) return;
    const controller = this.controller = new AbortController();
    const {signal} = controller;
    lifetime?.addEventListener('abort',()=>controller.abort(),{once:true,signal});
    this.queue = localOnly ? Promise.resolve<Selection>({engine:'piper',voice:voices.piper[0].id}) : selection().catch(error => this.fail(signal, error));
  }
  private fail(signal: AbortSignal, error: unknown) {
    if (signal.aborted) return;
    this.publish({type:'speech_error', code:error instanceof InworldLimit ? 'rate_limit_exceeded' : undefined, message:String(error)});
    this.stop();
  }
  event(event: any) {
    if (!this.controller) return;
    let text = speechAnswer(event);
    const update = event?.method === 'session/update' && event.params?.update;
    if (update?.sessionUpdate === 'agent_message_chunk') {
      if (this.spoken || this.prefix.length >= 512 || typeof update.content?.text !== 'string') return;
      this.prefix += update.content.text.slice(0, 512 - this.prefix.length);
      // Only a plain first sentence with a confirmed boundary. Leave Markdown,
      // partial words and punctuation at the chunk boundary to the final pass.
      const first = this.prefix.match(/^([\p{L}\p{N} ,—–-]+[.!?…]+)(?=\s+\p{L})/u)?.[1];
      if (!first || !visibleAnswer(first)) return;
      text = this.spoken = first;
    } else if (this.spoken && (event.type === 'opencode_result' || event.type === 'agy_result')) {
      if (text.startsWith(this.spoken)) text = text.slice(this.spoken.length);
      this.spoken = '';
    }
    if (!visibleAnswer(text)) return;
    const signal = this.controller.signal;
    const sentences = splitSentences(speechText(text));
    for (const sentence of sentences) {
      this.queue = this.queue.then(async choice => {
        if (!choice || signal.aborted) return;
        await this.speak(sentence, signal, (data, rate) => {
          if (!signal.aborted) this.publish({type:'speech_audio', data, rate});
        }, choice);
        return choice;
      }).catch(error => this.fail(signal, error));
    }
  }
  end(interrupted: boolean) {
    if (interrupted) { this.stop(); this.publish({type:'speech_cancel'}); return; }
    const signal = this.controller?.signal;
    this.queue.then(() => { if (signal && !signal.aborted) this.publish({type:'speech_done'}); });
  }
}

// Keep the complete buffer for report readers. A call can also consume the same
// PCM as it arrives, even through a reader that forwards the original promise.
export type Reading = Promise<Buffer> & {onPcm?:(receive:(pcm:Buffer)=>void)=>void};

export function piperReport(text:string, signal:AbortSignal):Reading {
  let receive:((pcm:Buffer)=>void)|undefined;
  const result=localReport(text,signal,pcm=>receive?.(pcm));
  return Object.assign(result,{onPcm(fn:(pcm:Buffer)=>void){receive=fn;}});
}

async function localReport(text:string,signal:AbortSignal,send:(pcm:Buffer)=>void) {
  const chunks:Buffer[]=[];
  let rest=Buffer.alloc(0);
  let samples=0, produced=0;
  // Pipe reads can split even a single PCM16 sample. Keep the interpolation
  // position absolute and wait for the next neighbour until actual EOF.
  function convert(block:Buffer,final=false) {
    const input=Buffer.concat([rest,block]);
    const start=samples-Math.floor(rest.length/2);
    samples=start+Math.floor(input.length/2);
    if(samples>60*22050 || (final && (!samples || input.length%2))) throw Error('Нет локальной озвучки');
    const end=final ? Math.floor(samples*24000/22050) : Math.ceil((samples-1)*24000/22050);
    if(end<=produced) {rest=input;return;}
    const pcm=Buffer.allocUnsafe((end-produced)*2);
    for(let i=0;produced<end;produced++,i+=2) {
      const pos=produced*22050/24000;
      const j=Math.floor(pos);
      const a=input.readInt16LE(2*(j-start));
      const b=input.readInt16LE(2*(Math.min(j+1,samples-1)-start));
      pcm.writeInt16LE(Math.round(a+(b-a)*(pos-j)),i);
    }
    rest=input.subarray(2*(Math.floor(produced*22050/24000)-start));
    chunks.push(pcm);
    send(pcm);
  }
  // Piper processes a line at a time. Feed complete sentences to one process.
  const lines=Array.from(new Intl.Segmenter('ru',{granularity:'sentence'}).segment(text),
    part=>part.segment.trim()).filter(Boolean)
    .map(line=>line+(listMarker(line)?' ':'\n')).join('').trimEnd();
  await piper(lines,signal,voices.piper[0].id,block=>convert(block));
  signal.throwIfAborted();
  convert(Buffer.alloc(0),true);
  return Buffer.concat(chunks);
}
