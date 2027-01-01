import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// Linux O_PATH pins the inode without opening the artifact for reading, even for special files.
const O_PATH = 0o10000000;
const child = (fd:number, name:string) => `/proc/self/fd/${fd}/${name}`;

function component(name:string) {
  return !!name && name!=='.' && name!=='..' && name!=='.git' && !/[\\\x00-\x1f\x7f]/.test(name);
}

// Read only a pinned, bounded, single-line Git control file.
function line(fd:number) {
  const size = fstatSync(fd).size;
  if (size<2 || size>4096) throw Error('Некорректный размер записи Git');
  const input = openSync('/proc/self/fd/'+fd, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(size+1);
    if (readSync(input,bytes,0,size+1,0)!==size || bytes[size-1]!==10)
      throw Error('Неполная запись Git');
    const value = bytes.toString('utf8',0,size-1);
    if (!Buffer.from(value).equals(bytes.subarray(0,size-1)) || /[\x00-\x1f\x7f]/.test(value))
      throw Error('Некорректная запись Git');
    return value;
  } finally { closeSync(input); }
}

// Evidence for this instant only. Never use a boolean proof to authorize a later file read.
export function verifiedArtifact(folder:string, branch:string, relative:string, absolute:string):boolean {
  const descriptors:number[] = [];
  const checks:(()=>boolean)[] = [];
  function pin(path:string, directory:boolean) {
    const fd = openSync(path,O_PATH | constants.O_NOFOLLOW);
    descriptors.push(fd);
    const info = fstatSync(fd,{bigint:true});
    if (directory ? !info.isDirectory() : !info.isFile() || info.nlink!==1n || info.size===0n)
      throw Error('Неожиданный тип объекта');
    checks.push(()=>{
      const now = lstatSync(path,{bigint:true});
      return now.dev===info.dev && now.ino===info.ino && (directory || now.ctimeNs===info.ctimeNs);
    });
    return fd;
  }
  function absent(fd:number,name:string) {
    const missing = () => !lstatSync(child(fd,name),{throwIfNoEntry:false});
    checks.push(missing);
    return missing();
  }
  const dir = (fd:number,name:string) => pin(child(fd,name),true);
  const metadata = (fd:number,name:string) => line(pin(child(fd,name),false));
  try {
    if (process.platform!=='linux' || ![folder,branch,relative,absolute].every(s=>
      typeof s==='string' && s.length>0 && s.length<=4096 && Buffer.from(s).toString()===s)) return false;
    const project = folder.slice(1).split('/');
    const path = relative.split('/');
    if (!folder.startsWith('/') || !project.every(component) || !path.every(component) ||
        branch.startsWith('-') || branch.includes('..') || branch.includes('@{') ||
        /[ ~^:?*\[]/.test(branch) || branch.endsWith('.') ||
        branch.split('/').some(part=>!component(part) || part.startsWith('.') || part.endsWith('.lock'))) return false;

    if (!absolute.endsWith('/'+relative)) return false;
    const tree = absolute.slice(0,-relative.length-1);
    const sibling = basename(tree);
    if (!component(sibling) || tree===folder || tree!==join(dirname(folder),sibling)) return false;

    const base = project.slice(0,-1).reduce(dir,pin('/',true));
    const common = dir(dir(base,basename(folder)),'.git');
    if (!absent(common,'commondir') || !absent(common,'gitdir')) return false;
    dir(common,'objects');
    dir(common,'refs');
    const head = metadata(common,'HEAD');
    if (!/^(?:ref: refs\/heads\/\S+|[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return false;
    const records = dir(common,'worktrees');
    const linked = dir(base,sibling);
    const pointer = metadata(linked,'.git');
    const prefix = 'gitdir: '+folder+'/.git/worktrees/';
    const id = pointer.slice(prefix.length);
    if (!pointer.startsWith(prefix) || !component(id) || id.includes('/')) return false;
    const admin = dir(records,id);
    if (metadata(admin,'gitdir')!==tree+'/.git' || metadata(admin,'commondir')!=='../..' ||
        metadata(admin,'HEAD')!=='ref: refs/heads/'+branch) return false;

    // A branch checked out more than once cannot identify a unique source.
    const expectedHead = 'ref: refs/heads/'+branch;
    if (head===expectedHead) return false;
    const entries = opendirSync('/proc/self/fd/'+records);
    try {
      let count=0;
      for (let entry; (entry=entries.readSync());) {
        if (++count>64 || !component(entry.name)) return false;
        if (entry.name!==id && metadata(dir(records,entry.name),'HEAD')===expectedHead) return false;
      }
    } finally { entries.closeSync(); }

    let location = linked;
    for (const part of path.slice(0,-1)) {
      location = dir(location,part);
      if (!absent(location,'.git')) return false;
    }
    pin(child(location,path[path.length-1]),false);
    return checks.every(check=>check());
  } catch {
    return false;
  } finally {
    for (const fd of descriptors) closeSync(fd);
  }
}
