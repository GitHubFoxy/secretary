import {GeminiSession} from './vercel-gemini';
// @ai-sdk/gateway 4.0.181 and @ai-sdk/openai 4.0.145 realtime event mapper.
const origin = 'ai-gateway.vercel.sh';

function outgoing(e: any) {
  switch (e.type) {
    case 'session.update': {
      const s = e.session, {input, output} = s.audio;
      if (input.turn_detection !== null) throw new Error('Требуется ручное завершение реплики');
      return {type:'session-update', config:{
        instructions:s.instructions, voice:output.voice, outputModalities:s.output_modalities,
        inputAudioFormat:input.format, outputAudioFormat:output.format,
        inputAudioTranscription:input.transcription, turnDetection:{type:'disabled'},
        providerOptions:s.max_output_tokens == null ? undefined : {max_output_tokens:s.max_output_tokens},
      }};
    }
    case 'input_audio_buffer.append': return {type:'input-audio-append', audio:e.audio};
    case 'input_audio_buffer.commit': return {type:'input-audio-commit'};
    case 'input_audio_buffer.clear': return {type:'input-audio-clear'};
    case 'response.create': return {type:'response-create', options:e.response && {
      instructions:e.response.instructions, modalities:e.response.output_modalities, metadata:e.response.metadata,
    }};
    case 'response.cancel': return {type:'response-cancel'};
    case 'conversation.item.truncate': return {
      type:'conversation-item-truncate', itemId:e.item_id, contentIndex:e.content_index, audioEndMs:e.audio_end_ms,
    };
    default: throw new Error('Неподдерживаемая команда Realtime');
  }
}

function incoming(e: any) {
  const raw = e.raw;
  switch (e.type) {
    case 'session-created': return {type:'session.created', session:raw?.session ?? {id:e.sessionId}};
    case 'session-updated':
      if (raw?.session?.audio?.input?.turn_detection != null) throw new Error('Включён VAD');
      return {type:'session.updated', session:raw?.session};
    case 'audio-committed':
      if (!e.itemId) throw new Error('Нет номера реплики');
      return {type:'input_audio_buffer.committed', item_id:e.itemId, previous_item_id:e.previousItemId};
    case 'input-transcription-completed':
      if (!e.itemId || typeof e.transcript !== 'string') throw new Error('Нет расшифровки');
      return {type:'conversation.item.input_audio_transcription.completed', item_id:e.itemId, transcript:e.transcript};
    case 'custom':
      if (raw?.type === 'conversation.item.input_audio_transcription.failed') return raw;
      break;
    case 'response-created':
    case 'response-done':
      if (!e.responseId) throw new Error('Нет номера ответа');
      return {type:e.type === 'response-created' ? 'response.created' : 'response.done',
        response:{...raw?.response, id:e.responseId, status:e.status ?? raw?.response?.status}};
    case 'audio-delta':
      if (!e.responseId || !e.itemId || typeof e.delta !== 'string') throw new Error('Нет данных аудио');
      return {type:'response.output_audio.delta', response_id:e.responseId, item_id:e.itemId, delta:e.delta};
    case 'audio-transcript-done':
      if (typeof e.transcript !== 'string') return;
      return {type:'response.output_audio_transcript.done', response_id:e.responseId, item_id:e.itemId, transcript:e.transcript};
    case 'text-done':
      if (typeof e.text !== 'string') return;
      return {type:'response.output_text.done', response_id:e.responseId, item_id:e.itemId, text:e.text};
    case 'error': return {type:'error', error:{code:e.code ?? raw?.error?.code, type:raw?.error?.type}};
  }
}

// The synchronous WebSocket returned to Realtime includes the asynchronous
// one-use token exchange in CONNECTING. Closing it must also abort that exchange.
class GatewaySocket extends EventTarget {
  private socket?: WebSocket;
  private auth = new AbortController();
  private ended = false;
  private active?: string;
  private session?:GeminiSession;
  onopen: WebSocket['onopen'] = null;
  onmessage: WebSocket['onmessage'] = null;
  onerror: WebSocket['onerror'] = null;
  onclose: WebSocket['onclose'] = null;
  readonly url: string;
  get readyState() { return this.ended ? 3 : this.socket?.readyState ?? 0; }
  get bufferedAmount() { return this.socket?.bufferedAmount ?? 0; }
  get protocol() { return this.socket?.protocol ?? ''; }

  constructor(model: string, key: string) {
    super();
    if(model==='google/gemini-live-1') this.session=new GeminiSession(
      event=>this.socket!.send(JSON.stringify(event)),
      event=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(event)})),
      ()=>this.close(),
    );
    this.url = 'wss://' + origin + '/v4/ai/realtime-model?ai-model-id=' + encodeURIComponent(model);
    for (const type of ['open','message','error','close'] as const) {
      this.addEventListener(type, event => {
        const handler = this[`on${type}`] as EventListener | null;
        handler?.call(this, event);
      });
    }
    this.connect(model, key).catch(() => this.fail());
  }

  private async connect(model: string, key: string) {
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
        if(this.session) return this.session.receive(JSON.parse(data));
        const event = incoming(JSON.parse(data));
        if (!event) return;
        if (event.type === 'response.created') this.active = event.response.id;
        if (event.type === 'response.done' && this.active === event.response.id) this.active = undefined;
        this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify(event)}));
      } catch { this.fail(); }
    };
  }

  send(data: string) {
    if (!this.socket || this.readyState !== 1) throw new Error('Realtime не подключён');
    if(this.session) return this.session.send(JSON.parse(data));
    const event = JSON.parse(data);
    // V4 cancel has no response ID. Never cancel a newer response by mistake.
    if (event.type === 'response.cancel' && event.response_id && event.response_id !== this.active) return;
    this.socket.send(JSON.stringify(outgoing(event)));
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

export function vercelRealtime(model:string, key:string): WebSocket {
  if (!['openai/gpt-realtime-mini','google/gemini-live-1'].includes(model) || !key.trim()) throw new Error('Недоступная конфигурация Vercel Realtime');
  return new GatewaySocket(model, key) as unknown as WebSocket;
}
