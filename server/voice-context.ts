import type { Database } from 'bun:sqlite';
import { chatMessage, visibleAnswer } from './chat';
import { filePath, validateFiles, type FileAttachment } from './files';
import type { Message } from './queue';
import { SECRETARY_ID } from './session';

type Pending = Pick<Message,'text'|'clientMessageId'|'callId'|'id'>[];
const budget = 6000;

// Reject the entire message before truncation, including multiline credentials.
const pathPattern = /[/\\]|%2f|%5c/i;
const credential = /password|passwd|secret(?!ary)|token|authorization|bearer|cookie|api[ _-]?key|private[ _-]?key|парол|секрет|токен|ключ|код доступа|номер аккаунта|код подтверждения|\bpin\b|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)/iu;
const opaqueValue = /[a-z0-9_+-]{24,}|(?:\d[ -]?){6,}|\b\w+\s*=|\[report #|NO_REPLY/iu;

export function sensitive(text: string) {
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  return pathPattern.test(normalized) || credential.test(normalized) || opaqueValue.test(normalized);
}

function attachment(file: FileAttachment) {
  try {
    const [valid] = validateFiles([file]);
    return `${valid.type.startsWith('image/') ? 'Фото' : 'Файл'}: ${filePath(valid)}`;
  } catch {
    // An original can disappear independently of the rest of the message.
    return '';
  }
}

export class VoiceContext {
  constructor(private db: Database) {}

  // call_turns is a projection of these same events, including GPT Live turns.
  private *messages() {
    using rows = this.db.prepare<{json:string}, [number]>(
      'SELECT json FROM events WHERE session_id = ? ORDER BY rowid DESC'
    );
    for (const row of rows.iterate(SECRETARY_ID)) {
      const event = JSON.parse(row.json);
      if (event.type === 'context_reset') return;
      if (event.hidden || event.system || event.type === 'system' || event.message?.role === 'system') continue;
      const message = chatMessage(event);
      if (message?.kind === 'report') {
        if (visibleAnswer(message.text.trim())) yield {label:`Отчёт #${message.report.id}`, text:message.text.trim(), report:true};
      } else if (message?.kind === 'user' || message?.kind === 'agent') {
        const owner = message.kind === 'user';
        const call = !!event.callId;
        const label = (call ? 'Звонок · ' : '') + (owner ? 'Владелец' : 'Secretary');
        const text = (message.text ?? '').trim();
        if (!owner && text && !visibleAnswer(text)) continue;
        yield {label, text, call:call && !event.cascade, files:owner ? message.files : undefined, report:false};
      }
    }
  }

  latestReport(pending: Pending = []): string {
    // Reports wait in the queue while Secretary is answering. Acceptance moves
    // them into events atomically. Use arrival order even for urgent messages.
    for (const item of pending.toSorted((a,b)=>b.id-a.id)) {
      const row = chatMessage({type:'user',clientMessageId:item.clientMessageId,callId:item.callId,message:{content:item.text}});
      if (row?.kind === 'report' && visibleAnswer(row.text.trim())) return `Отчёт #${row.report.id}: ${row.text.trim()}`;
    }
    for (const message of this.messages()) {
      if (message.report) return `${message.label}: ${message.text}`;
    }
    return '';
  }

  publicReport(pending?: Pending): string {
    const report = this.latestReport(pending);
    if (!report) return '';
    if (sensitive(report)) return 'Последний отчёт доступен только в чате.';
    return report.length > budget ? report.slice(0,budget-1) + '…' : report;
  }

  context(): string { return this.history('local'); }

  // The caller must obtain explicit consent for this call before sharing with GPT Live.
  publicContext(): string { return this.history('public'); }

  resumeContext(): string { return this.history('resume'); }

  private history(view: 'local' | 'public' | 'resume') {
    const lines: string[] = [];
    const seen = new Set<string>();
    const files = new Set<string>();
    let remaining = budget;
    for (const message of this.messages()) {
      if (view === 'public' && (message.report || sensitive(message.text))) continue;
      const paths: string[] = [];
      if (view !== 'public') {
        for (const file of message.files ?? []) {
          if (files.has(file.id)) continue;
          const path = attachment(file);
          if (!path) continue;
          paths.push(path);
          files.add(file.id);
        }
      }
      const prefix = message.label + ': ';
      const line = prefix + message.text;
      const includeText = message.text && !seen.has(line);
      if (!includeText && !paths.length) continue;
      seen.add(line);
      const suffix = paths.length ? '\n' + paths.join('\n') : '';
      const room = remaining - prefix.length - suffix.length;
      if (room < 1) break;
      const text = includeText ? message.text.slice(0, room).replace(/[\uD800-\uDBFF]$/, '') : '';
      const entry = prefix + text + suffix;
      // Use the same recency window on resume, without replaying ordinary chat.
      if (view !== 'resume' || message.call) lines.push(entry);
      else if (paths.length) lines.push(paths.join('\n'));
      remaining -= entry.length + 1;
      if (remaining <= 0 || (includeText && message.text.length > room)) break;
    }
    return lines.reverse().join('\n');
  }
}
