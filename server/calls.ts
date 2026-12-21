import type { Database } from 'bun:sqlite';
import { chatMessage } from './chat';
import { writeEvent } from './database';
import { SECRETARY_ID } from './session';

type Socket = (message: object) => void;
type Command = {id: unknown; callId: unknown};

function identity({id, callId}: Command) {
  if (id !== SECRETARY_ID || typeof callId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(callId))
    throw new Error('Некорректный звонок');
  return callId;
}

export class VoiceCalls {
  private active = new Map<Socket, {callId: string; cursor: number; started: number; lifetime: AbortController}>();

  constructor(private db: Database, private publish: (message: object) => void) {
    // No websocket from the previous process can still own an unfinished call.
    db.run('UPDATE voice_calls SET interrupted = 1 WHERE duration_ms IS NULL AND interrupted = 0');
  }

  private announce(callId: string, cursor: number, durationMs: number | null) {
    this.publish({type:'message', sessionId:SECRETARY_ID, message:{kind:'call', callId, cursor, durationMs}});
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
    this.active.set(socket, {callId, cursor, started:performance.now(), lifetime:new AbortController()});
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
    this.announce(callId, cursor, durationMs);
  }

  close(socket: Socket) {
    const call = this.active.get(socket);
    if (call) this.end({id:SECRETARY_ID, callId:call.callId, durationMs:Math.round(performance.now() - call.started)}, socket);
  }

  receipt(cmd: Command & {clientMessageId: string}) {
    identity(cmd);
    if (typeof cmd.clientMessageId !== 'string') throw new Error('Нет идентификатора сообщения');
    return {received: !!this.db.query('SELECT 1 FROM message_receipts WHERE id = ? AND session_id = ?').get(cmd.clientMessageId, SECRETARY_ID)};
  }

  transcript(cmd: Command) {
    const callId = identity(cmd);
    if (!this.db.query('SELECT 1 FROM voice_calls WHERE id = ?').get(callId)) throw new Error('Звонок не найден');
    const messages = [];
    const rows = this.db.query("SELECT json FROM events WHERE session_id = ? AND json_extract(json, '$.callId') = ? ORDER BY rowid");
    for (const row of rows.iterate(SECRETARY_ID, callId)) {
      const message = chatMessage(JSON.parse((row as {json:string}).json));
      if (message?.kind === 'user' || message?.kind === 'agent')
        messages.push({role:message.kind === 'user' ? 'user' : 'assistant', text:message.kind === 'user' ? message.text.replace(/^\[Голосовое \d+:\d\d\] /, '') : message.text});
    }
    return {messages};
  }
}
