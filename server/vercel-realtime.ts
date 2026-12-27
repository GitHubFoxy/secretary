import {GeminiSession} from './vercel-gemini';
// @ai-sdk/gateway 4.0.181 and @ai-sdk/openai 4.0.145 realtime event mapper.
const origin = 'ai-gateway.vercel.sh';

const delegate = 'delegate_to_secretary';
type Call = {type:'function_call',name:string,call_id:string,arguments:string};
type ToolTurn = {id?:string, call?:Call, cancelled?:boolean};

function toolConfig(response:any) {
  const tool = response.tools?.[0];
  if (!Array.isArray(response.tools) || response.tools.length !== 1 || response.tool_choice !== 'required' ||
      tool?.type !== 'function' || tool.name !== delegate || typeof tool.description !== 'string' ||
      tool.parameters?.type !== 'object') throw new Error('Недопустимый инструмент Realtime');
  const {type,name,description,parameters} = tool;
  // V4 response-create drops tools. The OpenAI mapper applies providerOptions
  // after setting tool_choice to auto, and omits empty config.tools entirely.
  return {type:'session-update',config:{tools:[{type,name,description,parameters}],
    providerOptions:{tool_choice:'required'}}};
}

function readCall(item:any, previous?:Call):Call {
  const {name,call_id,arguments:args} = item;
  if (name !== delegate || typeof call_id !== 'string' || !call_id.trim() || call_id.length > 200 ||
      call_id.includes('\0') || typeof args !== 'string' || (item.status != null && item.status !== 'completed') ||
      (previous && (previous.call_id !== call_id || previous.arguments !== args)))
    throw new Error('Некорректный вызов Realtime');
  const parsed = JSON.parse(args);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Некорректные аргументы');
  return {type:'function_call',name,call_id,arguments:args};
}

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
  private creating = false;
  private tool?: ToolTurn;
  private pendingCall?: string;
  private finishedTools = new Set<string>();
  private seenCalls = new Set<string>();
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
        const wire = JSON.parse(data);
        const event = this.receive(wire);
        if (!event) return;
        this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify(event)}));
      } catch { this.fail(); }
    };
  }

  private receive(wire:any) {
    const turn = this.tool;
    if (this.finishedTools.has(wire.responseId)) return;
    if (wire.type === 'function-call-arguments-done') {
      if (!turn || turn.cancelled || !turn.id || wire.responseId !== turn.id) return;
      turn.call = readCall({...wire,call_id:wire.callId},turn.call);
      return; // Arguments alone never authorize a call, even on a clean close.
    }
    const event = incoming(wire);
    if (!event) return;
    if (event.type === 'error') {
      this.creating = false;
      if (turn || this.pendingCall) throw new Error('Ошибка вызова Realtime');
    }
    if (event.type === 'response.created') {
      if (turn) {
        if (turn.id === event.response.id) return;
        if (turn.id || typeof event.response.id !== 'string') throw new Error('Неожиданный ответ');
        turn.id = event.response.id;
      }
      this.creating = false;
      this.active = event.response.id;
    }
    if (event.type !== 'response.done') return event;
    const response = event.response;
    const calls = Array.isArray(response.output) ? response.output.filter((item:any)=>item?.type !== 'message' && item?.type !== 'reasoning') : [];
    if (!turn || !turn.id || turn.id !== response.id) {
      if (turn) return;
      if (calls.length) {
        if (response.id !== this.active) return;
        throw new Error('Вызов инструмента не запрошен');
      }
      if (this.active === response.id) this.active = undefined;
      return event;
    }
    this.finishedTools.add(turn.id);
    this.active = undefined;
    this.tool = undefined;
    // Restore ordinary dialogue before a synchronous response.done listener
    // can submit the result or request another response.
    this.socket!.send(JSON.stringify({type:'session-update', config:{providerOptions:{tools:[],tool_choice:'auto'}}}));
    if (turn.cancelled || response.status !== 'completed') {
      return {type:'response.done',response:{...response,status:turn.cancelled?'cancelled':response.status,output:[]}};
    }
    const raw = wire.raw?.response;
    if ((raw?.id != null && raw.id !== turn.id) || (raw?.status != null && raw.status !== 'completed') ||
        (response.output !== undefined && (calls.length !== 1 || calls[0]?.type !== 'function_call'))) throw new Error('Неоднозначный вызов');
    const call = calls.length ? readCall(calls[0],turn.call) : turn.call;
    if (!call || this.seenCalls.has(call.call_id)) throw new Error('Нет уникального вызова');
    this.seenCalls.add(call.call_id);
    this.pendingCall = call.call_id;
    return {type:'response.done',response:{...response,output:[call]}};
  }

  send(data: string) {
    if (!this.socket || this.readyState !== 1) throw new Error('Realtime не подключён');
    if(this.session) return this.session.send(JSON.parse(data));
    const event = JSON.parse(data);
    // V4 cancel has no response ID. Never cancel a newer response by mistake.
    if (event.type === 'response.cancel' && event.response_id && event.response_id !== this.active) return;
    if (event.type === 'conversation.item.create') {
      const item = event.item;
      if (item?.type !== 'function_call_output' || typeof item.output !== 'string' || !item.output.trim())
        throw new Error('Некорректный результат Realtime');
      if (!this.pendingCall || this.pendingCall !== item.call_id) return;
      this.pendingCall = undefined; // A failed send is not proof of non-delivery.
      this.write({type:'conversation-item-create',item:{type:'function-call-output',callId:item.call_id,output:item.output}});
      return;
    }
    if (event.type === 'response.create') {
      if (this.tool || this.pendingCall) throw new Error('Вызов Realtime ещё не завершён');
      const response = event.response;
      if (response?.tools != null || response?.tool_choice != null) {
        if (this.active || this.creating) throw new Error('Ответ Realtime ещё не завершён');
        const update = toolConfig(response);
        this.tool = {};
        this.write(update);
      }
      this.creating = true;
    }
    if (event.type === 'response.cancel' && this.tool) this.tool.cancelled = true;
    this.write(outgoing(event));
  }

  private write(event:object) {
    try { this.socket!.send(JSON.stringify(event)); }
    catch (error) { this.close(); throw error; }
  }

  close(code?: number, reason?: string) {
    if (this.ended) return;
    if (this.socket) this.socket.close(code, reason);
    else this.finish(1006, false);
  }

  private fail() {
    if (this.ended) return;
    this.pendingCall = undefined;
    this.dispatchEvent(new Event('error'));
    this.close();
  }

  private finish(code: number, wasClean: boolean) {
    if (this.ended) return;
    this.ended = true;
    this.tool = undefined;
    this.pendingCall = undefined;
    this.auth.abort();
    this.dispatchEvent(new CloseEvent('close', {code, wasClean}));
  }
}

export function vercelRealtime(model:string, key:string): WebSocket {
  if (!['openai/gpt-realtime-mini','google/gemini-live-1'].includes(model) || !key.trim()) throw new Error('Недоступная конфигурация Vercel Realtime');
  return new GatewaySocket(model, key) as unknown as WebSocket;
}
