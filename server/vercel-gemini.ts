// @ai-sdk/google 4.0.149: both Google realtime codecs share these V4 events.
// Never treat model-supplied arguments as the owner's request.
const model = 'google/gemini-live-1';
const tool = {
  type:'function', name:'delegate_to_secretary',
  description:'Передать запрос владельца в Secretary для подтверждения. Не выполняет действие самостоятельно.',
  parameters:{type:'object', properties:{}},
};
const pcm = {type:'audio/pcm', rate:24000};

class GeminiSession {
  private phase: 'new'|'starting'|'ready'|'closing' = 'new';
  private interactions = false;
  private inputs = new Map<string,string>();
  private inputAt = -Infinity;
  private seen = new Set<string>();
  private pending?: string;
  private playing?: string;
  private interrupted = new Set<string>();

  constructor(private write:(e:object)=>void, private emit:(e:object)=>void, private close:()=>void) {}

  private interrupt() {
    if (this.playing) {
      this.interrupted.add(this.playing);
      if (this.interrupted.size > 64) this.interrupted.delete(this.interrupted.values().next().value!);
      this.playing = undefined;
    }
    this.emit({type:'session.output_audio.interrupted'});
  }

  private result(callId:string, content:string) {
    this.write({type:'conversation-item-create',item:{
      type:'function-call-output', callId, name:tool.name, output:JSON.stringify({result:content}),
    }});
  }

  send(e:any) {
    if (e.type === 'session.close') {
      if (this.phase === 'closing') return;
      this.phase = 'closing';
      // Bidi has no session-close event. Closing the transport ends its session.
      if (this.interactions) this.write({type:'session-close'});
      else this.close();
      return;
    }
    if (e.type === 'session.start' && this.phase === 'new') {
      this.phase = 'starting';
      this.write({type:'session-update',config:{
        instructions:(e.session?.instructions ?? '') +
          '\nДля делегирования вызови delegate_to_secretary без аргументов после полной фразы. Дождись результата функции, не утверждай выполнение заранее.',
        inputAudioFormat:pcm, outputAudioFormat:pcm, outputModalities:['audio'],
        inputAudioTranscription:{}, outputAudioTranscription:{}, tools:[tool],
      }});
      return;
    }
    if (this.phase !== 'ready') throw new Error('Сеанс Gemini не готов');
    switch (e.type) {
      case 'session.input_audio.append':
        this.write({type:'input-audio-append',audio:e.audio});
        return;
      case 'session.interrupt':
        return this.interrupt();
      case 'session.commentary.append':
        if (!this.pending || this.pending !== e.delegation_id) return;
        if (typeof e.content !== 'string' || !e.content.trim()) throw new Error('Пустой результат');
        this.pending = undefined;
        return this.result(e.delegation_id,e.content);
      default: throw new Error('Неподдерживаемая команда Gemini');
    }
  }

  private delegate(e:any) {
    const id = e.callId;
    if (typeof id !== 'string' || !id.trim() || id.includes('\0') || id.length>200 || e.name !== tool.name)
      throw new Error('Некорректный вызов Gemini');
    if (this.seen.has(id)) return;
    if (this.seen.size >= 120) throw new Error('Слишком много делегирований');
    this.seen.add(id);
    const fresh = performance.now() - this.inputAt <= 15000;
    this.inputAt = -Infinity;
    const args = JSON.parse(e.arguments);
    if (!fresh || this.pending || !args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).length)
      return this.result(id,'Действие не принято. Дождись подтверждения или попроси повторить запрос.');
    this.pending = id;
    this.emit({type:'session.delegation.created',delegation:{id,target:'client'}});
  }

  receive(e:any) {
    if (e.type === 'error') throw new Error('Ошибка Gemini');
    if (e.type === 'session-closed') {
      this.phase = 'closing';
      this.emit({type:'session.closed',reason:e.reason});
      return this.close();
    }
    if (e.type === 'session-created' && this.phase === 'starting') {
      const actual = e.raw?.interaction?.model ?? e.raw?.session?.model;
      if (actual != null && ![model,'gemini-live-1','models/gemini-live-1'].includes(actual))
        throw new Error('Подтверждена другая модель');
      this.interactions = ['interaction.created','interaction.connected'].includes(e.raw?.event_type);
      this.phase = 'ready';
      return this.emit({type:'session.started'});
    }
    if (this.phase !== 'ready') return;
    switch (e.type) {
      case 'session-started':
        this.interactions = true;
        return;
      case 'input-transcription-completed': {
        // Both mappers emit running snapshots, including duplicate final snapshots.
        const {itemId,transcript} = e;
        if (typeof itemId !== 'string' || !itemId || typeof transcript !== 'string' || transcript.length > 16000) throw new Error('Ошибка ASR');
        const prior = this.inputs.get(itemId) ?? '';
        if (prior.startsWith(transcript)) return;
        if (!transcript.startsWith(prior)) throw new Error('Изменилась ранее переданная расшифровка');
        this.inputs.set(itemId,transcript);
        if (this.inputs.size > 16) this.inputs.delete(this.inputs.keys().next().value!);
        const delta = transcript.slice(prior.length);
        if (delta.trim()) this.inputAt = performance.now();
        return this.emit({type:'session.input_transcript.delta',delta});
      }
      case 'response-done':
        this.inputAt = -Infinity;
        return;
      case 'speech-started':
        return this.interrupt();
      case 'audio-delta':
      case 'audio-transcript-delta':
        if (typeof e.responseId !== 'string' || !e.responseId || typeof e.delta !== 'string') throw new Error('Некорректный ответ Gemini');
        if (this.interrupted.has(e.responseId)) return;
        this.playing = e.responseId;
        this.inputAt = -Infinity;
        return this.emit({type:e.type === 'audio-delta' ? 'session.output_audio.delta' : 'session.output_transcript.delta',delta:e.delta});
      case 'function-call-arguments-done':
        return this.delegate(e);
      case 'custom':
        if (e.rawType === 'toolCallCancellation') {
          const ids = e.raw?.toolCallCancellation?.ids;
          if (!Array.isArray(ids)) throw new Error('Не указан отозванный вызов');
          for (const id of ids) {
            if (typeof id !== 'string' || this.seen.size >= 120 && !this.seen.has(id)) throw new Error('Ошибка отзыва');
            this.seen.add(id);
            if (this.pending !== id) continue;
            this.pending = undefined;
            this.emit({type:'session.delegation.cancelled',delegation_id:id});
          }
        }
        return;
    }
  }
}

const origin = 'ai-gateway.vercel.sh';
// The synchronous WebSocket returned to Realtime includes the asynchronous
// one-use token exchange in CONNECTING. Closing it must also abort that exchange.
class GatewaySocket extends EventTarget {
  private socket?: WebSocket;
  private auth = new AbortController();
  private ended = false;
  private session = new GeminiSession(
    event => this.socket!.send(JSON.stringify(event)),
    event => this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify(event)})),
    () => this.close(),
  );
  onopen: WebSocket['onopen'] = null;
  onmessage: WebSocket['onmessage'] = null;
  onerror: WebSocket['onerror'] = null;
  onclose: WebSocket['onclose'] = null;
  readonly url: string;
  get readyState() { return this.ended ? 3 : this.socket?.readyState ?? 0; }
  get bufferedAmount() { return this.socket?.bufferedAmount ?? 0; }
  get protocol() { return this.socket?.protocol ?? ''; }

  constructor(key: string) {
    super();
    this.url = 'wss://' + origin + '/v4/ai/realtime-model?ai-model-id=' + encodeURIComponent(model);
    for (const type of ['open','message','error','close'] as const) {
      this.addEventListener(type, event => {
        const handler = this[`on${type}`] as EventListener | null;
        handler?.call(this, event);
      });
    }
    this.connect(key).catch(() => this.fail());
  }

  private async connect(key: string) {
    const response = await fetch('https://' + origin + '/v1/realtime/client-secrets', {
      method:'POST', redirect:'error', headers:{Authorization:'Bearer ' + key, 'Content-Type':'application/json'},
      body:JSON.stringify({model}), signal:AbortSignal.any([this.auth.signal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok) throw new Error('Авторизация Realtime отклонена');
    const {token} = await response.json() as {token?:string};
    if (this.ended) return;
    if (typeof token !== 'string' || !token) throw new Error('Нет токена Realtime');
    const ws = this.socket = new WebSocket(this.url, ['ai-gateway-realtime.v1','ai-gateway-auth.' + token]);
    ws.onopen = () => {
      if (ws.readyState === 1 && !this.ended) this.dispatchEvent(new Event('open'));
    };
    ws.onerror = () => this.fail();
    ws.onclose = e => this.finish(e.code, e.wasClean);
    ws.onmessage = ({data}) => {
      if (this.readyState !== 1) return;
      try {
        if (typeof data !== 'string' || data.length > 2_000_000) throw new Error();
        this.session.receive(JSON.parse(data));
      } catch { this.fail(); }
    };
  }

  send(data: string) {
    if (!this.socket || this.readyState !== 1) throw new Error('Realtime не подключён');
    this.session.send(JSON.parse(data));
  }

  close(code?: number, reason?: string) {
    if (this.ended) return;
    if (this.socket) this.socket.close(code, reason);
    else this.finish(1006, false);
  }

  private fail() {
    if (this.ended) return;
    this.dispatchEvent(new Event('error'));
    this.close();
  }

  private finish(code: number, wasClean: boolean) {
    if (this.ended) return;
    this.ended = true;
    this.auth.abort();
    this.dispatchEvent(new CloseEvent('close', {code, wasClean}));
  }
}

export function vercelGemini(key:string): WebSocket {
  if (!key.trim()) throw new Error('Нет ключа Vercel');
  return new GatewaySocket(key) as unknown as WebSocket;
}
