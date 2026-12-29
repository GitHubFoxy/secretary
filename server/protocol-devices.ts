import {closeSync,constants,fstatSync,openSync,readFileSync} from 'node:fs';
import {coolAC} from './fast-cli';
import {playLG,type LgIO} from './fast-lg';
import {validated,type Action} from './virtual-devices';

type Config={allow:Action[];mac?:string;lg?:Parameters<typeof playLG>[0];ac?:string};
type Sample={id:string;seconds:number;connection:AbortSignal};
export type VideoNode={readVideo:(id:string,signal:AbortSignal)=>Promise<Sample|undefined>};

// Host-local only. Pin the exact grant for the entire action, including
// the interval between a status request and the corresponding write.
function grant(path:string) {
  try {
    const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const file=fstatSync(fd);
      if(!file.isFile() || file.uid!==process.getuid?.() || file.mode&0o077 || file.nlink!==1 || file.size>8192) return;
      const raw=readFileSync(fd,'utf8');
      return {raw,ino:file.ino,changed:file.ctimeMs};
    } finally {closeSync(fd);}
  } catch {return;}
}

export class ProtocolDevices {
  constructor(private file:string,private node:VideoNode,private io?:LgIO){}
  async run(plan:Action[],signal:AbortSignal,authorized:()=>boolean) {
    const denied='Команда не запущена. Проверьте разрешения устройств на Host.';
    if(signal.aborted || !authorized()) return denied;
    const initial=grant(this.file);
    if(!initial) return denied;
    let config:Config;
    try {config=JSON.parse(initial.raw);} catch {return denied;}
    const actions=validated(plan);
    const allowed=validated(config?.allow);
    if(!actions.length || actions.some(a=>!allowed.includes(a))) return denied;
    const ok=()=>{
      if(signal.aborted || !authorized()) return false;
      const current=grant(this.file);
      return current?.raw===initial.raw && current.ino===initial.ino && current.changed===initial.changed;
    };
    const execute=async (action:Action)=>{
      const deadline=AbortSignal.timeout(action==='video'?15000:8000);
      const stop=AbortSignal.any([signal,deadline]);
      const permitted=()=>!stop.aborted && ok();
      try {
        if(!permitted()) return 'нет разрешения';
        if(action==='video'){
          if(!config.mac || typeof config.mac!=='string' || !config.lg) return 'не настроено';
          const start=performance.now();
          const source=await this.node.readVideo(config.mac,stop);
          if(!source || !/^[\w-]{11}$/.test(source.id) || !Number.isSafeInteger(source.seconds) ||
             source.seconds<0 || source.seconds>=86400 || source.connection.aborted || performance.now()-start>5000)
            return 'нет свежих данных Helium';
          const connected=AbortSignal.any([source.connection,stop]);
          const live=()=>!connected.aborted && performance.now()-start<=5000 && permitted();
          if(!live()) return 'нет разрешения';
          const recheck=async()=>{
            if(!live()) return false;
            const current=await this.node.readVideo(config.mac!,connected);
            const elapsed=(performance.now()-start)/1000;
            return live() && current?.connection===source.connection && current.id===source.id &&
              Number.isSafeInteger(current.seconds) && current.seconds>=source.seconds && current.seconds<=source.seconds+Math.ceil(elapsed);
          };
          const confirmed=await playLG(config.lg,{id:source.id,seconds:source.seconds},connected,live,this.io,recheck);
          if(confirmed && !connected.aborted && permitted()) return 'воспроизведение с позиции Helium подтверждено';
        } else {
          if(typeof config.ac!=='string' || !config.ac) return 'не настроено';
          if(await coolAC(config.ac,stop,permitted) && permitted()) return 'охлаждение подтверждено';
        }
      } catch { /* Never forward transport errors or subprocess output. */ }
      if(signal.aborted) return 'проверка отменена, результат неизвестен';
      if(deadline.aborted) return 'истекло время проверки, результат неизвестен';
      return 'результат не подтверждён';
    };
    const results=await Promise.all(actions.map(async a=>(a==='video'?'LG':'Кондиционер')+' — '+await execute(a)+'.'));
    return results.join(' ');
  }
}
