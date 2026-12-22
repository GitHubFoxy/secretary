import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../database';
import { LiveChat } from '../live-chat';
import { Sessions } from '../sessions';

export function dictationChat() {
  const root = mkdtempSync(join(tmpdir(),'dictation-'));
  const db = openDatabase(':memory:');
  const sent:string[] = [];
  const sessions = new Sessions(db,{
    turns:{claude:async(options,text)=>{
      options.onSessionId(crypto.randomUUID());
      options.onDispatching();
      options.onAccepted();
      sent.push(text);
      return true;
    }},
    checkModel:async()=>{},onEvent(){},onChange(){},
  });
  sessions.load(root);
  return {chat:new LiveChat(sessions,db),sent,close(){
    db.close();
    rmSync(root,{recursive:true,force:true});
  }};
}
