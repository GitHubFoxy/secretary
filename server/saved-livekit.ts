import {createDecipheriv, createHash} from 'node:crypto';
import {fstatSync, openSync, readFileSync, closeSync, constants} from 'node:fs';
import {join} from 'node:path';

// Voice routes resolve synchronously. Read a single snapshot of the three
// Secrets records and never keep credentials in the persisted call settings.
export function savedLiveKit(root:string) {
  function read(name:string) {
    const fd = openSync(join(root,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const stat=fstatSync(fd);
      if(!stat.isFile() || stat.uid!==process.getuid!() || (stat.mode & 0o077)) throw Error();
      return readFileSync(fd);
    } finally { closeSync(fd); }
  }
  try {
    const data=JSON.parse(read('secrets.json').toString());
    const records=[data.LIVEKIT_URL,data.LIVEKIT_API_KEY,data.LIVEKIT_API_SECRET];
    if(records.some(x=>!x)) return;
    const master=read('secrets.key');
    const [url,key,secret]=records.map(record=>{
      const bytes=Buffer.from(record.value);
      const decipher=createDecipheriv('aes-256-gcm',master,Buffer.from(record.iv));
      decipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([decipher.update(bytes.subarray(0,-16)),decipher.final()]).toString();
    });
    if(!/^wss:\/\/[a-z0-9-]+\.livekit\.cloud\/?$/i.test(url)) return;
    return {key,secret,version:createHash('sha256').update(JSON.stringify(records)).digest('hex')};
  } catch { return; }
}
