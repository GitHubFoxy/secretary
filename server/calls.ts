import { receivedQueueId } from './message-receipts';
import { hasCallTurns } from './chat';
import type { Database } from 'bun:sqlite';
import { writeEvent } from './database';
import { SECRETARY_ID } from './session-id';

type Socket = (message: object) => void;
type Command = {id: unknown; callId: unknown};

function identity({id, callId}: Command) {
  if (id !== SECRETARY_ID || typeof callId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(callId))
    throw new Error('Некорректный звонок');
  return callId;
}

export class VoiceCalls {
  private active = new Map<Socket, {callId: string; cursor: number; started: number; lifetime: AbortController; turnIds:Set<string>; finalized:Set<string>; knowledgeStream?:object}>();

  constructor(private db: Database, private publish: (message: object) => void, private onEnd?: (socket: Socket) => void) {
    // No websocket from the previous process can still own an unfinished call.
    db.run('UPDATE voice_calls SET interrupted = 1 WHERE duration_ms IS NULL AND interrupted = 0');
  }

  get busy() { return this.active.size > 0; }

  private announce(callId: string, cursor: number, durationMs: number | null) {
    this.publish({type:'message', sessionId:SECRETARY_ID, message:{kind:'call', callId, cursor, durationMs, hasTurns:hasCallTurns(this.db, SECRETARY_ID, callId)}});
  }

  start(cmd: Command, socket: Socket) {
    const callId = identity(cmd);
    const previous = this.active.get(socket);
    if (previous?.callId === callId) return;
    if (this.db.query('SELECT 1 FROM voice_calls WHERE id = ?').get(callId)) throw new Error('id звонка уже использован');
    this.close(socket);
    const cursor = this.db.transaction(() => {
      const cursor = writeEvent(this.db, SECRETARY_ID, {type:'call_start', callId});
      this.db.query('INSERT INTO voice_calls (id) VALUES (?)').run(callId);
      return cursor;
    })();
    this.active.set(socket, {callId, cursor, started:performance.now(), lifetime:new AbortController(),turnIds:new Set(),finalized:new Set()});
    this.announce(callId, cursor, null);
  }

  requireActive(cmd: Command, socket: Socket) {
    const callId = identity(cmd);
    const call = this.active.get(socket);
    if (call?.callId !== callId) throw new Error('Звонок не активен на этом соединении');
    return call;
  }

  target(cmd: Command, socket: Socket, send: Socket = socket) {
    const {lifetime: {signal}} = this.requireActive(cmd, socket);
    return Object.assign((message: object) => { if (!signal.aborted) send(message); }, {owner:socket, signal});
  }

  end(cmd: Command & {durationMs: number}, socket: Socket) {
    const {callId, cursor, lifetime} = this.requireActive(cmd, socket);
    const {durationMs} = cmd;
    if (!Number.isSafeInteger(durationMs) || durationMs < 0) throw new Error('Некорректная длительность звонка');
    this.db.query('UPDATE voice_calls SET duration_ms = ? WHERE id = ?').run(durationMs, callId);
    this.active.delete(socket);
    lifetime.abort();
    this.onEnd?.(socket);
    this.announce(callId, cursor, durationMs);
  }

  close(socket: Socket) {
    const call = this.active.get(socket);
    if (call) this.end({id:SECRETARY_ID, callId:call.callId, durationMs:Math.round(performance.now() - call.started)}, socket);
  }

  receipt(cmd: Command & {clientMessageId: string}) {
    identity(cmd);
    if (typeof cmd.clientMessageId !== 'string') throw new Error('Нет идентификатора сообщения');
    return {received: receivedQueueId(this.db, SECRETARY_ID, cmd.clientMessageId) !== undefined};
  }

  transcript(cmd: Command) {
    const callId = identity(cmd);
    if (!this.db.query('SELECT 1 FROM voice_calls WHERE id = ?').get(callId)) throw new Error('Звонок не найден');
    const messages = this.db.query<{role:'user' | 'assistant'; text:string}, [number, string]>(
      'SELECT role, text FROM call_turns WHERE session_id = ? AND call_id = ? ORDER BY event_id'
    ).all(SECRETARY_ID, callId);
    return {messages};
  }
}
