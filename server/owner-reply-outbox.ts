import {createHash} from 'node:crypto';
import type {Database} from 'bun:sqlite';
import {writeEvent} from './database';
import {flushReplies} from './replies';
import {SECRETARY_ID} from './session-id';

type Delivered = {event:{type:'owner_reply';replySource:'tool';text:string;replyId:string};cursor:number;batch:ReturnType<typeof flushReplies>};

// Only explicit tool input reaches this queue. A retry never opens a harness or replays MCP.
export class OwnerReplyOutbox {
  private timer?:ReturnType<typeof setTimeout>;
  private delay=500;
  private broadcast?:Delivered;

  constructor(private db:Database, private publish:(item:Delivered)=>void) {}

  send(queueId:number,text:string,running?:number) {
    const id=queueId+'-'+createHash('sha256').update(text).digest('hex');
    // Both durable paths share one FIFO, including a failure between successive replies.
    const add=(table:'owner_reply_intents'|'owner_reply_outbox')=>this.db.run(
      `INSERT INTO ${table}(id,text,running,seq) VALUES(?,?,?,1+max(
        coalesce((SELECT max(seq) FROM owner_reply_intents),0),
        coalesce((SELECT max(seq) FROM owner_reply_outbox),0))) ON CONFLICT(id) DO NOTHING`,
      [id,text,running ?? null]);
    const staged=this.db.query('SELECT 1 FROM owner_reply_intents WHERE id=? UNION ALL SELECT 1 FROM owner_reply_outbox WHERE id=?').get(id,id);
    if(!staged) {
      try { add('owner_reply_intents'); }
      catch {
        // If staging itself is unavailable, require a durable outbox row before accepting.
        add('owner_reply_outbox');
      }
    }
    if(!this.timer) this.drain();
    const [cursor]=this.db.query('SELECT cursor FROM owner_reply_outbox WHERE id=?').values(id)[0] ?? [null];
    return {delivered:cursor!=null,replyId:id,cursor:cursor as number|null};
  }

  private commit() {
    return this.db.transaction(():Delivered|undefined=>{
      const row=this.db.query<{id:string;text:string},[]>('SELECT id,text FROM owner_reply_outbox WHERE cursor IS NULL ORDER BY seq LIMIT 1').get();
      if(!row) return;
      const event={type:'owner_reply',replySource:'tool',text:row.text,replyId:row.id} as const;
      const cursor=writeEvent(this.db,SECRETARY_ID,event);
      const batch=flushReplies(this.db,{cursor,sessionId:SECRETARY_ID,seen:false});
      this.db.run('UPDATE owner_reply_outbox SET cursor=?,text=NULL WHERE id=?',[cursor,row.id]);
      return {event,cursor,batch};
    })();
  }

  private defer(ms:number) {
    this.timer=setTimeout(()=>this.drain(),ms);
    this.timer.unref?.();
  }

  drain() {
    clearTimeout(this.timer);
    this.timer=undefined;
    try {
      const retry=this.db.query<{deadline:number;delay:number},[]>('SELECT deadline,delay FROM owner_reply_retry').get();
      if(retry) {
        this.delay=retry.delay;
        const remaining=retry.deadline-Date.now();
        if(remaining>0) return this.defer(Math.min(remaining,30000));
      }
      this.db.transaction(()=>{
        this.db.run(`INSERT INTO owner_reply_outbox(id,text,running,seq)
          SELECT id,text,running,seq FROM owner_reply_intents WHERE true ORDER BY seq ON CONFLICT(id) DO NOTHING`);
        this.db.run('DELETE FROM owner_reply_intents');
      })();
      while(this.broadcast ??= this.commit()) {
        this.publish(this.broadcast);
        this.broadcast=undefined;
      }
      if(retry) this.db.run('DELETE FROM owner_reply_retry');
      this.delay=500;
    } catch (error) {
      // A committed cursor is the receipt even if its live notification was lost.
      if(error instanceof RangeError && error.message.includes('closed database')) return;
      console.error('Owner reply delivery deferred',error instanceof Error ? error.name : 'storage');
      const wait=this.delay;
      this.delay=Math.min(30000,wait*2);
      this.defer(wait);
      try {
        this.db.run('INSERT OR REPLACE INTO owner_reply_retry VALUES(1,?,?)',[Date.now()+wait,this.delay]);
      } catch { console.error('Cannot persist owner reply retry deadline'); }
    }
  }
}
