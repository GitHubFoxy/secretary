import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { agentAnswer, chatTranscript, friendlyErrorMessage, usageLimit } from './chat';
import { writeEvent } from './database';
import type { Turn, TurnOptions } from './harness';
import { validateImages } from './images';
import { filePath, validateFiles, type FileAttachment } from './files';
import type { Image } from './images';
import { MessageQueue, type Message } from './queue';

export type SessionRow = { id: number; node_id: string | null; parent_id: number | null; harness: string; model: string; folder: string; branch: string | null; harness_session_id: string | null; status: string; name: string | null; reasoning: string | null; hidden: number; orphaned_worker?: number };
export type Status = 'idle' | 'running' | 'interrupted' | 'stopped';
export type TurnContext = Pick<TurnOptions, 'mcpUrl' | 'mcpToken' | 'systemPrompt' | 'mcpRoot' | 'mcpRole'>;

export const SECRETARY_ID = 1;

// The main Secretary Agent session and sessions inside its folder belong to Secretary itself, not to the owner's list.
export function isInternal(row: Pick<SessionRow, 'id' | 'folder'>) {
  return row.id === SECRETARY_ID || row.folder.split('/').includes('.secretary');
}

// Level-1 Specialist: direct child of Secretary Agent or a top-level session created by the Owner.
export function isSpecialist(row: Pick<SessionRow, 'id' | 'parent_id' | 'orphaned_worker'>) {
  return row.id !== SECRETARY_ID && !row.orphaned_worker && (row.parent_id === null || row.parent_id === SECRETARY_ID);
}

type ActiveTurn = {
  items: Message[];
  interrupt: AbortController;
  stop: AbortController;
  delivery: 'waiting' | 'dispatched' | 'accepted';
  // Interrupted for an urgent message: the queue goes on without idle status or a report to the parent.
  restarting: boolean;
  // Interrupted by the owner; the request id comes back in interrupt_result.
  userInterrupt?: { requestId?: string };
  answer: string;
  limit?: { resetsAt?: number };
};

export class Session {
  readonly queue: MessageQueue;
  private turn?: ActiveTurn;
  private stopped = false;
  private deleted = false;
  private listeners: ((event: any, cursor?: number) => void)[] = [];
  onComplete?: (answer: string) => void;
  onUsageLimit?: (limit: { resetsAt?: number }) => void;

  constructor(
    private db: Database,
    private row: SessionRow,
    private resolveTurn: (row: SessionRow) => Turn | undefined,
    private turnContext: (row: SessionRow) => TurnContext = () => ({}),
    private nodeAvailable: () => boolean = () => true,
  ) {
    this.queue = new MessageQueue(db, row.id, (event, cursor) => this.publish(event, cursor));
  }

  get context() { return this.turnContext(this.info); }
  get id() { return this.row.id; }
  get info() { return this.db.query('SELECT * FROM sessions WHERE id = ?').get(this.id) as SessionRow; }
  events(limit?: number) {
    const rows = limit === undefined
      ? this.db.query('SELECT json FROM events WHERE session_id = ? ORDER BY rowid').all(this.id)
      : this.db.query('SELECT json FROM events WHERE session_id = ? ORDER BY rowid DESC LIMIT ?').all(this.id, limit).reverse();
    return (rows as { json: string }[]).map(row => JSON.parse(row.json));
  }
  onEvent(callback: (event: any, cursor?: number) => void) { this.listeners.push(callback); }

  setHidden(hidden: boolean) {
    if (isInternal(this.row) || typeof hidden !== 'boolean') throw new Error('Недопустимое изменение видимости сессии');
    this.db.query('UPDATE sessions SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, this.id);
  }

  setName(name: unknown) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) throw new Error('Название должно содержать от 1 до 100 символов');
    this.row.name = name.trim();
    this.db.query('UPDATE sessions SET name = ? WHERE id = ?').run(this.row.name, this.id);
  }

  // Switching harness starts a new harness session: the old context cannot be resumed by the other harness.
  // The chat itself goes on; the next turn hands the new harness a transcript.
  configure(harness: string, model: string, reasoning: string | null) {
    if (this.deleted) throw new Error('Сессия удалена');
    if (this.turn) throw new Error('Сессия работает');
    const { harness: oldHarness, model: oldModel, reasoning: oldReasoning } = this.row;
    if (harness === oldHarness && model === oldModel && reasoning === oldReasoning) return;
    if (harness !== oldHarness) this.row.harness_session_id = null;
    Object.assign(this.row, { harness, model, reasoning });
    this.db.query('UPDATE sessions SET harness = ?, model = ?, reasoning = ?, harness_session_id = ? WHERE id = ?').run(harness, model, reasoning, this.row.harness_session_id, this.id);
    this.emit({ type: 'model_switch', from: { harness: oldHarness, model: oldModel, reasoning: oldReasoning }, to: { harness, model, reasoning } });
  }

  delete() {
    if (this.id === SECRETARY_ID) throw new Error('Нельзя удалить Secretary Agent');
    if (this.turn) throw new Error('Сначала остановите сессию');
    this.db.transaction(() => {
      this.db.query('UPDATE sessions SET parent_id = NULL, orphaned_worker = 1 WHERE parent_id = ?').run(this.id);
      this.queue.discard();
      this.db.query('DELETE FROM message_receipts WHERE session_id = ?').run(this.id);
      this.db.query('DELETE FROM schedules WHERE session_id = ?').run(this.id);
      this.db.query('DELETE FROM events WHERE session_id = ?').run(this.id);
      this.db.query('DELETE FROM notes WHERE session_id = ?').run(this.id);
      this.db.query('DELETE FROM drafts WHERE session_id = ?').run(this.id);
      this.db.query('DELETE FROM sessions WHERE id = ?').run(this.id);
    })();
    this.deleted = true;
    this.listeners = [];
    this.onComplete = undefined;
  }

  // An ordinary message waits for the turn to end. An immediate one interrupts the running turn and goes next.
  // The message is stored before returning: the client only gets a confirmation for a stored message.
  send(text: unknown, input?: unknown, immediate = false, voice = false, speechTarget?: (message: object) => void, inputFiles?: unknown, clientMessageId?: unknown) {
    if (this.deleted) throw new Error('Сессия удалена');
    if (clientMessageId !== undefined && (typeof clientMessageId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(clientMessageId))) throw new Error('Некорректный id сообщения');
    if (typeof text !== 'string') throw new Error('Некорректный текст сообщения');
    if (this.row.node_id !== null && [input, inputFiles].some(value => Array.isArray(value) && value.length)) {
      throw new Error('Файлы и изображения для Node пока не поддерживаются');
    }
    const images = validateImages(input);
    const files = validateFiles(inputFiles);
    if (images.some(image => image.originalId && !files.some(file => file.id === image.originalId))) throw new Error('Оригинал изображения не найден среди вложений');
    if (!text.trim() && !images.length && !files.length) throw new Error('Сообщение пустое');
    const digest = clientMessageId === undefined ? undefined : createHash('sha256').update(JSON.stringify([text, images, files, immediate, voice])).digest('hex');
    const receipt = digest === undefined ? null : this.db.query('SELECT session_id, digest FROM message_receipts WHERE id = ?').get(clientMessageId as string) as {session_id: number; digest: string} | null;
    if (receipt) {
      if (receipt.session_id !== this.id || receipt.digest !== digest) throw new Error('id сообщения уже использован для другой отправки');
      return;
    }
    this.requireAccess();
    const urgent = immediate && !!this.turn;
    this.queue.add(text, images, urgent, voice, speechTarget, files, false, digest === undefined ? undefined : () => {
      this.db.query('INSERT INTO message_receipts VALUES (?, ?, ?)').run(clientMessageId as string, this.id, digest);
    });
    this.stopped = false;
    this.startOrInterrupt(urgent);
  }

  async compact() {
    if (this.deleted) throw new Error('Сессия удалена');
    if (this.turn || this.queue.length) throw new Error('Сессия работает или в очереди есть сообщения');
    if (!this.row.harness_session_id) throw new Error('Нет контекста для сжатия');
    this.stopped = false;
    await this.runTurn([], true);
  }

  showFiles(files: FileAttachment[], text: string) {
    if (this.row.node_id !== null) throw new Error('Файлы с Node пока не поддерживаются');
    this.emit({ type: 'agent_files', text, files });
  }

  get revoked() { return this.row.node_id !== null && !this.nodeAvailable(); }

  requireAccess() {
    if (this.revoked) throw new Error('Доступ к Node отозван');
  }

  cancelQueued(id: unknown) {
    if (this.row.node_id === null) throw new Error('Отмена доступна только на Node');
    this.queue.cancel(id, this.turn?.items ?? []);
  }

  sendQueued(id: unknown) {
    this.requireAccess();
    this.queue.promote(id, this.turn?.items ?? []);
    this.stopped = false;
    this.startOrInterrupt(true);
  }

  private startOrInterrupt(urgent: boolean) {
    if (!this.turn) void this.next();
    else if (urgent) { this.turn.restarting = true; this.turn.interrupt.abort(); }
  }

  interrupt(requestId?: string) {
    if (!this.turn || this.turn.userInterrupt) return false;
    this.turn.userInterrupt = { requestId };
    this.turn.interrupt.abort();
    return true;
  }

  // Stopping cancels messages that have not reached the harness. They stay in history as not sent.
  stop() {
    this.stopped = true;
    const turn = this.turn;
    this.queue.dropAll(item => turn && turn.delivery !== 'waiting' && turn.items.includes(item) ? 'delivery_uncertain' : 'cancelled');
    if (turn) turn.stop.abort();
    else this.setStatus('stopped');
  }

  // Advancing the schedule and persisting its message must be one transaction.
  enqueueScheduled(text: string, commit: () => void) {
    if (this.deleted) throw new Error('Сессия удалена');
    this.requireAccess();
    this.queue.add(text, [], false, false, undefined, [], false, commit);
    this.stopped = false;
    this.resumePending();
  }

  recoverInterrupted(hadHarnessSession: boolean) {
    this.db.transaction(() => {
      this.db.query("UPDATE sessions SET status = 'interrupted' WHERE id = ?").run(this.id);
      if (hadHarnessSession && this.row.node_id === null) this.queue.add('Secretary перезапустился посреди твоего хода. Продолжи работу с того места, где остановился; если всё уже сделано — коротко подведи итог.', [], true, false, undefined, [], true);
    })();
  }

  resumePending() {
    if (!this.turn && !this.deleted && this.queue.length) void this.next();
  }

  emit(event: unknown) {
    const cursor = writeEvent(this.db, this.id, event);
    this.publish(event, cursor);
  }
  private publish(event: unknown, cursor?: number) { for (const listener of this.listeners) listener(event, cursor); }

  private setStatus(status: Status) {
    if (this.info.status === status) return;
    const event = { type: 'status', status };
    const cursor = this.db.transaction(() => {
      this.db.query('UPDATE sessions SET status = ? WHERE id = ?').run(status, this.id);
      return writeEvent(this.db, this.id, event);
    })();
    this.publish(event, cursor);
  }

  private async next() {
    const items = this.queue.peek();
    if (!items.length) return;
    await this.runTurn(items, false);
  }

  // Message turns and compaction share one lifecycle; compaction has no queued messages or parent report.
  private async runTurn(items: Message[], compact: boolean) {
    const run = this.resolveTurn(this.row);
    if (!run) {
      if (compact) throw new Error('Машина или harness недоступны');
      if (this.info.status === 'running') this.setStatus('interrupted');
      return;
    }
    const turn: ActiveTurn = this.turn = { items, interrupt: new AbortController(), stop: new AbortController(), delivery: 'waiting', restarting: false, answer: '' };
    this.setStatus('running');
    const speechTarget = this.id === SECRETARY_ID ? items.findLast(item => item.voice && item.speechTarget)?.speechTarget : undefined;
    if (speechTarget) this.publish({ type: 'speech_start', speechTarget });
    let completed = false;
    let failure: string | undefined;
    try {
      // Several urgent messages go as one turn but stay separate in history.
      const history = !compact && !this.row.harness_session_id ? chatTranscript(this.db, this.id) : '';
      const text = compact ? '/compact' : history + items.map(item => [item.text, ...item.files.map(file => `Файл: ${filePath(file)} (${file.name}, ${file.size} байт)`)].filter(Boolean).join('\n')).filter(Boolean).join('\n\n');
      const images: Image[] = items.flatMap(item => item.images);
      const options: TurnOptions = {
        ...this.context,
        folder: this.row.folder, model: this.row.model, reasoning: this.row.reasoning, resumeId: this.row.harness_session_id, secretary: this.id === SECRETARY_ID,
        ...(compact ? { compact: true } : {}),
        interrupt: turn.interrupt.signal, stop: turn.stop.signal,
        onSessionId: id => {
          if (this.turn !== turn || compact || id === this.row.harness_session_id) return;
          this.db.query('UPDATE sessions SET harness_session_id = ? WHERE id = ?').run(id, this.id);
          this.row.harness_session_id = id;
        },
        onDispatching: () => {
          if (this.turn !== turn || turn.delivery !== 'waiting') return;
          this.queue.inFlight(items);
          turn.delivery = 'dispatched';
        },
        onAccepted: () => {
          if (this.turn !== turn || turn.delivery === 'accepted') return;
          if (turn.delivery !== 'dispatched') throw new Error('Harness accepted before dispatch');
          this.queue.accept(items);
          turn.delivery = 'accepted';
        },
        onEvent: event => {
          if (this.turn !== turn) return;
          if (!compact) {
            turn.limit = usageLimit(event) ?? turn.limit;
            turn.answer = agentAnswer(event) ?? turn.answer;
          }
          if (speechTarget) this.publish({type:'speech_event', event});
          this.emit(event);
        },
      };
      completed = await run(options, text, images);
      if (!compact && completed && turn.delivery !== 'accepted') completed = false;
      if (!completed && !turn.interrupt.signal.aborted && !turn.stop.signal.aborted) {
        if (compact) this.emit({type:'error', message:'Не удалось сжать контекст'});
        else if (turn.delivery !== 'accepted') this.emit({type:'error', message:'Агент завершился без подтверждения сообщения'});
      }
    } catch (error) {
      // A turn interrupted for an urgent message restarts at once, so its error is not shown.
      if (compact || !turn.restarting) {
        if (!compact) failure = error instanceof Error ? error.message : String(error);
        const event = { type: 'error', message: String(error) };
        if (!compact) turn.limit = usageLimit(event) ?? turn.limit;
        this.emit(event);
      }
    }
    if (speechTarget) this.publish({ type: 'speech_end', interrupted: !completed || turn.interrupt.signal.aborted || turn.stop.signal.aborted });
    this.finish(turn, completed, failure);
  }

  private finish(turn: ActiveTurn, completed: boolean, failure?: string) {
    // Messages of the turn that never reached history: cancelled if the harness never saw them, uncertain if it might have.
    if (turn.userInterrupt || turn.delivery === 'dispatched') this.queue.drop(turn.items, turn.delivery === 'waiting' ? 'cancelled' : 'delivery_uncertain');
    const requestId = turn.userInterrupt?.requestId;
    if (requestId) this.publish({ type: 'interrupt_result', requestId, outcome: completed ? 'completed' : 'ended' });
    this.turn = undefined;
    // A turn interrupted for an urgent message is not finished: status stays running, no report.
    if (!this.stopped && turn.restarting && !completed && this.queue.length) { void this.next(); return; }
    this.setStatus(this.stopped ? 'stopped' : completed || turn.userInterrupt ? 'idle' : 'interrupted');
    if (!completed && turn.limit && !turn.userInterrupt && !turn.stop.signal.aborted && !this.stopped) {
      this.emit({ type: 'usage_limit', ...turn.limit });
      try { this.onUsageLimit?.(turn.limit); } catch (error) { console.error('Usage limit recovery failed', error); }
    }
    // The queue goes on once the turn's messages have left it, whichever way. A failure before dispatch keeps them queued,
    // so a broken launch does not loop; resumePending or the next message retries.
    if (!this.stopped && !turn.items.some(item => this.queue.has(item)) && this.queue.length) void this.next();
    // The parent gets a short Russian hint; the raw failure stays in this Session's events for logs and MCP.
    if (failure && !completed && !turn.limit && !turn.userInterrupt && !turn.stop.signal.aborted && !this.stopped && !turn.restarting) {
      try { this.onComplete?.(`Ход упал: ${friendlyErrorMessage(failure)}`); } catch (error) { console.error('Report failed', error); }
    }
    if (completed && !turn.userInterrupt && !turn.stop.signal.aborted && turn.items.length) {
      try { this.onComplete?.(turn.answer); } catch (error) { console.error('Report failed', error); }
    }
  }
}
