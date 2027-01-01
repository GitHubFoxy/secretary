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
    const args=[id,text,running ?? null];
    try {
      this.db.run('INSERT INTO owner_reply_intents(id,text,running) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING',args);
    } catch {
      // If staging itself is unavailable, require a durable outbox row before accepting.
      this.db.run('INSERT INTO owner_reply_outbox(id,text,running) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING',args);
    }
    if(!this.timer) this.drain();
    const [cursor]=this.db.query('SELECT cursor FROM owner_reply_outbox WHERE id=?').values(id)[0] ?? [null];
    return {delivered:cursor!=null,replyId:id,cursor:cursor as number|null};
  }

  private commit() {
    return this.db.transaction(():Delivered|undefined=>{
      const row=this.db.query<{id:string;text:string},[]>('SELECT id,text FROM owner_reply_outbox WHERE cursor IS NULL ORDER BY rowid LIMIT 1').get();
      if(!row) return;
      const event={type:'owner_reply',replySource:'tool',text:row.text,replyId:row.id} as const;
      const cursor=writeEvent(this.db,SECRETARY_ID,event);
      const batch=flushReplies(this.db,{cursor,sessionId:SECRETARY_ID,seen:false});
      this.db.run('UPDATE owner_reply_outbox SET cursor=?,text=NULL WHERE id=?',[cursor,row.id]);
      return {event,cursor,batch};
    })();
  }

  drain() {
    clearTimeout(this.timer);
    this.timer=undefined;
    try {
      this.db.transaction(()=>{
        this.db.run(`INSERT INTO owner_reply_outbox(id,text,running)
          SELECT id,text,running FROM owner_reply_intents WHERE true ORDER BY rowid ON CONFLICT(id) DO NOTHING`);
        this.db.run('DELETE FROM owner_reply_intents');
      })();
      while(this.broadcast ??= this.commit()) {
        this.publish(this.broadcast);
        this.broadcast=undefined;
      }
      this.delay=500;
    } catch (error) {
      // A committed cursor is the receipt even if its live notification was lost.
      if(error instanceof RangeError && error.message.includes('closed database')) return;
      console.error('Owner reply delivery deferred',error instanceof Error ? error.name : 'storage');
      this.timer=setTimeout(()=>this.drain(),this.delay);
      this.timer.unref?.();
      this.delay=Math.min(30000,this.delay*2);
    }
  }
}
