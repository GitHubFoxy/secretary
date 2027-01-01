import { nodeImages } from './images';
import { validNodeFolder } from './node-folder.js';
import type { Database } from 'bun:sqlite';
import { isHarness } from './harnesses';
import { harnessTiming, type Turn, type TurnOptions } from './harness';

type Socket = { send(data:string):number; close(code?:number):void };
type Active = {
  vm?:boolean; options: TurnOptions; seq:number; accepted:boolean; harness:string;
  steering: ReturnType<typeof remoteSteering>;
  finish(ok:boolean, error?:string):void;
};
type Link = {
  id:string; socket:Socket; active:Map<string, Active>; timer:ReturnType<typeof setInterval>;
  vmState?:string; vmError?:string; last:number; ready:boolean; codexImages?:boolean; folders?:Map<string,(ok:boolean)=>void>;
};
type Machine = {id:string; name:string; home:string; platform:string; harnesses:string};
const digest = (token:string) => new Bun.CryptoHasher('sha256').update(token).digest('hex');
const clean = (value:unknown, max:number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);

function remoteSteering(o:TurnOptions, write:(frame:object)=>void) {
  let generation = 0;
  const pending = new Map<string, (status:unknown)=>void>();
  const cancelled = () => o.stop.aborted || o.interrupt.aborted;
  function publish(seq:number) {
    if (generation === seq) return;
    generation = seq;
    o.onSteer?.(seq ? async (text, onDispatching) => {
      if (generation !== seq || cancelled()) return 'rejected';
      const messageId = crypto.randomUUID();
      return new Promise<'accepted'|'rejected'>((resolve,reject) => {
        const settle = (status:unknown) => {
          clearTimeout(timer);
          pending.delete(messageId);
          if (status === 'accepted' || status === 'rejected') resolve(status);
          else reject(new Error('delivery_uncertain'));
        };
        const timer = setTimeout(() => settle(null), harnessTiming.remoteSteerDeadlineMs);
        pending.set(messageId,settle);
        try {
          onDispatching();
        } catch (error) {
          clearTimeout(timer);
          pending.delete(messageId);
          throw error;
        }
        write({type:'steer',generation:seq,messageId,text});
      });
    } : null);
  }
  return {
    ready(seq:number) { if (!cancelled()) publish(seq); },
    result(id:string,status:unknown) { pending.get(id)?.(status); },
    close() {
      for (const settle of pending.values()) settle(null);
      publish(0);
    },
  };
}

export class Nodes {
  private codes = new Map<string,{name:string,expiresAt:number}>();
  private links = new Map<string,Link>();

  onRevoke?: (id:string) => void;

  constructor(private db:Database, private changed:(connectedId?:string)=>void) {
    db.exec(`CREATE TABLE IF NOT EXISTS nodes(
      id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, token_hash TEXT UNIQUE,
      platform TEXT NOT NULL DEFAULT '', home TEXT NOT NULL DEFAULT '', harnesses TEXT NOT NULL DEFAULT '[]'
    )`);
    if (!db.query("SELECT 1 FROM pragma_table_info('nodes') WHERE name='revoked_name'").get())
      db.exec('ALTER TABLE nodes ADD COLUMN revoked_name TEXT');
    db.exec("CREATE TABLE IF NOT EXISTS background_vms(parent TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL)");
    if (!db.query("SELECT 1 FROM pragma_table_info('background_vms') WHERE name='disabling'").get())
      db.exec('ALTER TABLE background_vms ADD COLUMN disabling INTEGER NOT NULL DEFAULT 0');
  }

  revoked() {
    return this.db.query("SELECT id,COALESCE(revoked_name,'') AS name FROM nodes WHERE token_hash IS NULL ORDER BY name,id").all() as {id:string; name:string}[];
  }

  list() {
    const rows = this.db.query('SELECT id,name,platform,home,harnesses FROM nodes WHERE token_hash IS NOT NULL ORDER BY name').all() as Machine[];
    const vms = this.db.query('SELECT * FROM background_vms').all() as {parent:string,name:string,disabling:number}[];
    return rows.flatMap(row => {
      const link = this.links.get(row.id);
      const vm = vms.find(v=>v.parent===row.id);
      const vmState = vm?.disabling ? 'stopping' : link?.vmState;
      const status = vmState ? {vmState, ...(link?.vmError ? {vmError:link.vmError} : {})} : {};
      const parent = {...row, ...status, harnesses:JSON.parse(row.harnesses) as string[], online:!!link?.ready};
      if (!vm) return [parent];
      return [parent, {id:row.id+'/vm', name:vm.name, parentNodeId:row.id, home:'/workspace', platform:'linux',
        harnesses:['codex'], online:!!link?.ready && (vmState==='running' || vmState==='stopped'), ...status}];
    });
  }

  configureVM(id:string, enabled:boolean) {
    const link=this.links.get(id);
    const parent=this.list().find(n=>n.id===id);
    if (!link?.ready || !link.vmState || !parent) throw Error('Подключите совместимую Node с Codex');
    if (link.vmState==='stopping' && (enabled || !link.vmError)) throw Error('Ждём подтверждения отключения фоновой машины');
    if (['starting','checking'].includes(link.vmState) || [...link.active.values()].some(t=>t.vm)) throw Error('Дождитесь завершения задач фоновой машины');
    const name=parent.name+' VM';
    if (enabled && (this.list().some(n=>n.id!==id+'/vm' && n.name.toLowerCase()===name.toLowerCase()) ||
      [...this.codes.values()].some(c=>c.expiresAt>Date.now() && c.name.toLowerCase()===name.toLowerCase())))
      throw Error('Имя фоновой машины занято');
    if (enabled) {
      if (!['available','error'].includes(link.vmState)) throw Error('Фоновая работа уже включена');
      this.db.query('INSERT INTO background_vms(parent,name) VALUES(?,?) ON CONFLICT(parent) DO NOTHING').run(id,name);
    } else {
      if (link.vmState==='available') return;
      this.db.query('UPDATE background_vms SET disabling=1 WHERE parent=?').run(id);
    }
    link.vmState=enabled?'starting':'stopping';
    link.vmError=undefined;
    this.write(link,{type:'configureVM',enabled});
    this.changed();
  }

  issue(name:string) {
    name = typeof name === 'string' ? name.trim() : '';
    if (!clean(name,48) || /[\[\]\/]/.test(name)) throw new Error('Проверьте имя машины');
    const same = (value:string) => value.toLowerCase() === name.toLowerCase();
    if (this.list().some(n => same(n.name)) || ['host','local'].some(same)) throw new Error('Имя машины занято');
    for (const [code,item] of this.codes) if (item.expiresAt <= Date.now() || same(item.name)) this.codes.delete(code);
    const code = crypto.randomUUID().replaceAll('-','');
    const expiresAt = Date.now()+600000;
    this.codes.set(code,{name,expiresAt});
    return {code,expiresAt};
  }

  async pair(req:Request) {
    if (req.method !== 'POST' || req.headers.has('origin') || Number(req.headers.get('content-length') ?? Infinity)>1024)
      return new Response(null,{status:400});
    const {code} = await req.json().catch(()=>null) ?? {};
    const item = this.codes.get(code);
    this.codes.delete(code);
    if (!item || item.expiresAt <= Date.now()) return new Response(null,{status:403});
    const id = crypto.randomUUID(), token = crypto.randomUUID()+crypto.randomUUID();
    this.db.query('INSERT INTO nodes(id,name,token_hash) VALUES(?,?,?)').run(id,item.name,digest(token));
    this.changed();
    return Response.json({id,token},{headers:{'Cache-Control':'no-store'}});
  }

  revoke(id:string) {
    if (typeof id !== 'string') throw new Error('Некорректный id Node');
    const vm = this.db.query("DELETE FROM background_vms WHERE parent=? RETURNING parent").get(id);
    if (vm) this.onRevoke?.(id+'/vm');
    const result = this.db.query("UPDATE nodes SET token_hash=NULL,revoked_name=name,name='revoked/'||id WHERE id=? AND token_hash IS NOT NULL").run(id);
    if (!result.changes) return;
    try {
      this.onRevoke?.(id);
    } finally {
      const link = this.links.get(id);
      if (link) this.close(link);
      if (!link?.ready) this.changed();
    }
  }

  authorize(req:Request) {
    const token = req.headers.get('authorization')?.match(/^Bearer (\S+)$/)?.[1];
    if (!token || req.headers.has('origin')) return;
    return (this.db.query('SELECT id FROM nodes WHERE token_hash=?').get(digest(token)) as {id:string}|null)?.id;
  }

  connect(id:string, socket:Socket) {
    // A second process may still be running a harness. Do not evict a healthy link.
    if (this.links.has(id) || !this.list().some(n=>n.id===id)) return socket.close(1008);
    const link:Link = {id,socket,ready:false,last:Date.now(),active:new Map(),timer:setInterval(()=>{
      if (Date.now()-link.last>13000) this.close(link);
      else if (link.ready) this.write(link,{type:'ping'});
    },4000)};
    this.links.set(id,link);
  }

  canSendImages(id:string) {
    return this.links.get(id)?.codexImages===true;
  }

  async prepareFolder(id:string,folder:string,maxNew=4096) {
    if (id.endsWith('/vm')) {
      if (folder!=='/workspace' || !this.list().some(n=>n.id===id && n.online)) throw Error('Для VM нужна доступная машина и папка /workspace');
      return;
    }
    const link=this.links.get(id);
    if (!link?.ready) throw Error('Для создания Specialist подключите Node');
    const pending=link.folders;
    if (!pending) throw Error('Для создания Specialist обновите Secretary Node на целевой машине');
    const requestId=crypto.randomUUID();
    await new Promise<void>((resolve,reject)=>{
      const finish=(ok:boolean)=>{
        clearTimeout(timer);
        pending.delete(requestId);
        if (ok) resolve();
        else reject(Error('Node не подтвердила папку. Проверьте подключение и права. Новую папку можно создать внутри домашней папки.'));
      };
      const timer=setTimeout(()=>finish(false),10000);
      pending.set(requestId,finish);
      this.write(link,{type:'prepareFolder',requestId,folder,maxNew});
    });
  }

  disconnect(id:string,socket:Socket) {
    const link = this.links.get(id);
    if (link?.socket===socket) this.close(link);
  }

  private close(link:Link) {
    if (this.links.get(link.id)!==link) return;
    this.links.delete(link.id);
    clearInterval(link.timer);
    for (const finish of link.folders?.values() ?? []) finish(false);
    for (const turn of link.active.values()) turn.finish(false,'Связь с машиной потеряна. Ход прерван.');
    link.socket.close();
    if (link.ready) this.changed();
  }

  private write(link:Link, data:object) {
    if (this.links.get(link.id)!==link) return;
    try { if (link.socket.send(JSON.stringify(data))!==0) return; } catch {}
    this.close(link);
  }

  receive(id:string,socket:Socket,raw:string|Buffer) {
    const link=this.links.get(id);
    if (link?.socket!==socket) return;
    try {
      if (raw.length>2_000_000) return this.close(link);
      const msg=JSON.parse(String(raw));
      if (!link.ready) {
        if (msg.type!=='hello' || !clean(msg.platform,64) || !clean(msg.home,4096) || !validNodeFolder(msg.home,msg.platform) ||
            !Array.isArray(msg.harnesses) || msg.harnesses.length>4 || !msg.harnesses.every(isHarness)) return this.close(link);
        this.db.query('UPDATE nodes SET platform=?,home=?,harnesses=? WHERE id=?').run(msg.platform,msg.home,JSON.stringify(msg.harnesses),id);
        if (msg.prepareFolder===true) link.folders=new Map();
        link.codexImages=msg.codexImages===true;
        link.ready=true;
        const vm=msg.backgroundVM===true && msg.harnesses.includes('codex');
        if (vm) {
          const guest=this.db.query('SELECT disabling FROM background_vms WHERE parent=?').get(id) as {disabling:number}|null;
          link.vmState=guest?.disabling?'stopping':guest?'checking':'available';
        }
        this.write(link,{type:'ready',...(vm?{backgroundVM:link.vmState==='checking'}:{})});
        // ready запрещает запуски, но только configureVM запрашивает остановку и disabled.
        if (link.vmState==='stopping') this.write(link,{type:'configureVM',enabled:false});
        this.changed(id);
        return;
      }
      if (msg.type==='vmStatus' && link.vmState) {
        if (link.vmState==='available') return;
        if (link.vmState==='stopping') {
          if (msg.state==='disabled') {
            this.db.query('DELETE FROM background_vms WHERE parent=?').run(id);
            link.vmState='available';
            link.vmError=undefined;
          } else if (msg.state==='error') {
            link.vmError=typeof msg.error==='string' && msg.error ? msg.error.slice(0,400) : 'Не удалось отключить фоновую машину';
          } else return;
          this.changed();
          return;
        }
        if (!['starting','running','stopped','error'].includes(msg.state)) return this.close(link);
        link.vmState=msg.state;
        link.vmError=typeof msg.error==='string'?msg.error.slice(0,400):undefined;
        this.changed(msg.state==='running' || msg.state==='stopped' ? id+'/vm':undefined);
        return;
      }
      if (msg.type==='pong') { link.last=Date.now(); return; }
      if (msg.type==='folderReady') return link.folders?.get(msg.requestId)?.(msg.ok===true);
      const turn=link.active.get(msg.turnId);
      if (!turn) return;
      if (msg.type==='mcp') return void this.proxy(link,turn,msg);
      if (!Number.isSafeInteger(msg.seq) || msg.seq>turn.seq+1) return this.close(link);
      if (msg.seq<=turn.seq) return;
      turn.seq=msg.seq;
      const o=turn.options;
      switch (msg.type) {
        case 'accepted':
          if (!turn.accepted) { o.onAccepted(); turn.accepted=true; }
          break;
        case 'steerReady':
          if (turn.accepted) turn.steering.ready(msg.ready === true ? msg.seq : 0);
          break;
        case 'steerResult':
          turn.steering.result(msg.messageId,msg.status);
          break;
        case 'sessionId':
          if (clean(msg.id,512)) o.onSessionId(msg.id);
          break;
        case 'preview':
          if (turn.accepted && (msg.text === null || typeof msg.text === 'string')) o.onPreview?.(msg.text);
          break;
        case 'event':
          if (harnessEvent(turn.harness,msg.event)) o.onEvent(msg.event);
          break;
        case 'finish':
          turn.finish(msg.ok===true && (turn.accepted || !!o.compact), clean(msg.error,1024) ? msg.error : undefined);
          break;
        default: this.close(link);
      }
    } catch { this.close(link); }
  }

  private async proxy(link:Link,turn:Active,{turnId,requestId,body}:any) {
    const o=turn.options;
    if (!clean(requestId,128) || !o.mcpUrl || !o.mcpToken || o.mcpRole!=='specialist' ||
        (!turn.accepted && !['initialize','notifications/initialized','tools/list'].includes(body?.method)) ||
        o.stop.aborted || o.interrupt.aborted) {
      this.write(link,{type:'mcpResult',turnId,requestId,status:403,body:''});
      return;
    }
    let status=502, result='';
    try {
      const response=await fetch(o.mcpUrl,{method:'POST',redirect:'error',headers:{
        Authorization:'Bearer '+o.mcpToken,'Content-Type':'application/json'
      },body:JSON.stringify(body),signal:AbortSignal.any([o.stop,o.interrupt,AbortSignal.timeout(30000)])});
      result=await response.text();
      status=response.status;
    } catch {}
    if (link.active.get(turnId)===turn) this.write(link,{type:'mcpResult',turnId,requestId,status,body:result});
  }

  turn(nodeId:string,sessionId:number,harness:string):Turn {
    return (o,text,images)=>new Promise<boolean>((resolve,reject)=>{
      const vm=nodeId.endsWith('/vm');
      const link=this.links.get(vm?nodeId.slice(0,-3):nodeId);
      const node=this.list().find(n=>n.id===nodeId);
      if (!link?.ready || !node?.harnesses.includes(harness) || (vm && (!node.online || o.folder!=='/workspace'))) throw new Error('Машина или агент недоступны');
      if ((images.length && (vm || !link.codexImages || o.compact)) || o.secretary || !validNodeFolder(o.folder,node.platform)) throw new Error('Недопустимый удалённый ход');
      if (o.stop.aborted || o.interrupt.aborted) return resolve(false);
      const pictures=nodeImages(images,harness);
      const turnId=crypto.randomUUID();
      const {folder,model,reasoning,resumeId,compact,mcpRole,systemPrompt}=o;
      let deadline:ReturnType<typeof setTimeout> | undefined;
      const steering=remoteSteering(o,frame=>this.write(link,{...frame,turnId}));
      const cancel=(type:'stop'|'interrupt')=>{
        steering.close();
        // Heartbeats prove connectivity, not that the harness has stopped.
        deadline ??= setTimeout(()=>this.close(link), harnessTiming.interruptDeadlineMs);
        this.write(link,{type,turnId});
      };
      const stop=()=>cancel('stop');
      const interrupt=()=>cancel('interrupt');
      o.onDispatching();
      link.active.set(turnId,{vm,steering,seq:0,accepted:false,harness,options:o,finish(ok,error){
        clearTimeout(deadline);
        link.active.delete(turnId);
        steering.close();
        o.stop.removeEventListener('abort',stop);
        o.interrupt.removeEventListener('abort',interrupt);
        if (error) reject(new Error(error));
        else resolve(ok);
      }});
      o.stop.addEventListener('abort',stop);
      o.interrupt.addEventListener('abort',interrupt);
      this.write(link,{type:'start',...(vm?{vm:true}:{}),...(pictures.length ? {images:pictures}:{}),preview:!!o.onPreview,steer:!!o.onSteer,turnId,sessionId,harness,text,
        options:{folder,model,reasoning,resumeId,compact,mcpRole,systemPrompt},mcp:mcpRole==='specialist' && !!o.mcpUrl});
    });
  }
}

// Never accept Host lifecycle, files, approvals or owner messages from a Node.
function harnessEvent(harness:string,e:any) {
  if (!e || typeof e!=='object' || Array.isArray(e)) return false;
  if (harness==='claude') return ['result','assistant','system'].includes(e.type);
  if (!e.type) return typeof e.method==='string' && !!e.params;
  return (harness==='opencode' || harness==='agy') && e.type===harness+'_result' && typeof e.text==='string';
}
