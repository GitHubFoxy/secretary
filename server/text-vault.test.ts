import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { TextVault } from './text-vault';

const scope = crypto.randomUUID();
const other = crypto.randomUUID();

function fixture() {
  const dir = mkdtempSync(tmpdir()+'/text-vault-');
  const root = dir+'/vault', path = dir+'/test.sqlite';
  const open = () => {
    const db = new Database(path);
    db.run('PRAGMA journal_mode=WAL');
    return db;
  };
  let db = open();
  let vault = new TextVault(db,root);
  return {
    dir, root, path, open,
    get db(){ return db; },
    get vault(){ return vault; },
    restart(){ db.close(); db=open(); vault=new TextVault(db,root); },
    file(){
      const folder = readdirSync(root+'/'+scope).find(n=>n.length===64);
      return root+'/'+scope+'/'+folder+'/SKILL.md';
    },
    [Symbol.dispose](){ db.close(); rmSync(dir,{recursive:true}); },
  };
}

test('CAS across connections, immutable history, exact rollback and restart',()=>{
  using f = fixture();
  const peer = f.open();
  try {
    const second = new TextVault(peer,f.root);
    expect(second.list(scope,0)).toEqual([]);
    const text = 'Сравни варианты.\n\n';
    f.vault.save(scope,0,'review',text,0);
    expect(readFileSync(f.file(),'utf8')).toBe(text);
    expect(()=>second.save(scope,0,'review','conflict',0)).toThrow();
    second.save(scope,0,'review','changed',1);
    expect(()=>f.vault.save(scope,0,'review','late',1)).toThrow();
    expect(()=>f.vault.rollback(scope,0,'review',1,1)).toThrow();
    f.vault.rollback(scope,0,'review',1,2);
    expect(()=>second.rollback(scope,0,'review',1,2)).toThrow();
    second.save(scope,0,'another','independent',0);
    f.restart();
    expect(f.vault.list(scope,0)).toEqual([
      {name:'another',text:'independent',version:1,versions:[1]},
      {name:'review',text,version:3,versions:[1,2,3]},
    ]);
    f.vault.rollback(scope,0,'review',2,3);
    expect(second.list(scope,0)[1].text).toBe('changed');
  } finally { peer.close(); }
});

test('epoch changes fence old connections, writes and rollbacks across all names',()=>{
  using f = fixture();
  f.vault.save(scope,1,'review','one',0);
  f.vault.save(scope,1,'review','two',1);
  f.vault.save(other,1,'review','separate',0);
  const peer = f.open();
  try {
    expect(new TextVault(peer,f.root).list(scope,2)).toEqual([]);
    expect(()=>f.vault.save(scope,1,'new','late',0)).toThrow();
    expect(()=>f.vault.rollback(scope,1,'review',1,2)).toThrow();
  } finally { peer.close(); }
  f.restart();
  expect(()=>f.vault.list(scope,1)).toThrow();
  expect(()=>f.vault.rollback(scope,2,'review',1,2)).toThrow();
  f.vault.save(scope,2,'review','fresh',0);
  expect(f.vault.list(scope,2)).toEqual([{name:'review',text:'fresh',version:1,versions:[1]}]);
  expect(f.vault.list(other,1)[0].text).toBe('separate');
});

test('restoring an old SQLite snapshot cannot reopen a retired epoch',()=>{
  using f = fixture();
  f.vault.save(scope,1,'review','old',0);
  f.db.run('VACUUM INTO ?',[f.dir+'/old']);
  f.vault.list(scope,2);
  f.db.close();
  copyFileSync(f.dir+'/old',f.path);
  f.restart();
  expect(()=>f.vault.list(scope,1)).toThrow();
});

test('invalid keys, versions and directory links cannot escape the vault',()=>{
  using f = fixture();
  for (const id of ['','../escape',scope+'/..','invalid'])
    expect(()=>f.vault.list(id,0)).toThrow();
  for (const n of [-1,0.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]){
    expect(()=>f.vault.list(scope,n)).toThrow();
    expect(()=>f.vault.save(scope,0,'review','task',n)).toThrow();
  }
  for(const name of ['','..','../unsafe','bad\0name'])
    expect(()=>f.vault.save(scope,0,name,'task',0)).toThrow();
  symlinkSync(f.dir,f.root+'/'+scope);
  expect(()=>f.vault.save(scope,0,'review','task',0)).toThrow();
  symlinkSync(f.root,f.dir+'/alias');
  expect(()=>new TextVault(f.db,f.dir+'/alias')).toThrow();
});

test('tampering, links, missing revisions and damaged epoch markers fail closed',()=>{
  for(const damage of ['bytes','link','hardlink','missing','journal','epoch']){
    using f = fixture();
    f.vault.save(scope,1,'review','one',0);
    const file = f.file();
    f.vault.save(scope,1,'review','two',1);
    if(damage==='bytes') writeFileSync(file,'bad');
    if(damage==='journal') f.db.run('DELETE FROM text_vault_log WHERE version=2');
    if(damage==='epoch') writeFileSync(f.root+'/'+scope+'/epoch','bad');
    if(['link','hardlink','missing'].includes(damage)){
      unlinkSync(file);
      writeFileSync(f.dir+'/external','one');
      if(damage==='link') symlinkSync(f.dir+'/external',file);
      if(damage==='hardlink') linkSync(f.dir+'/external',file);
    }
    f.restart();
    expect(()=>f.vault.list(scope,1)).toThrow();
    expect(()=>f.vault.save(scope,1,'review','new',2)).toThrow();
    expect(()=>f.vault.rollback(scope,1,'review',1,2)).toThrow();
  }
});

test('death with uncommitted SQL leaves the old head and a safe retry',()=>{
  using f = fixture();
  f.vault.save(scope,1,'review','one',0);
  const child = Bun.spawnSync([process.execPath,'-e',`
    import {Database} from 'bun:sqlite';
    import {TextVault} from ${JSON.stringify(import.meta.dir+'/text-vault.ts')};
    const db=new Database(${JSON.stringify(f.path)});
    const vault=new TextVault(db,${JSON.stringify(f.root)});
    db.transaction(()=>{
      vault.save(${JSON.stringify(scope)},1,'review','two',1);
      process.kill(process.pid,'SIGKILL');
    }).immediate();
  `]);
  expect(child.signalCode).toBe('SIGKILL');
  f.restart();
  expect(f.vault.list(scope,1)[0].text).toBe('one');
  f.vault.save(scope,1,'review','two',1);
  expect(f.vault.list(scope,1)[0].versions).toEqual([1,2]);
});

test('a concurrent writer cannot publish while another connection holds the write lock',()=>{
  using f = fixture();
  const peer = f.open();
  try {
    peer.run('PRAGMA busy_timeout=0');
    const second = new TextVault(peer,f.root);
    f.vault.list(scope,1);
    f.db.transaction(()=>{
      f.vault.save(scope,1,'review','winner',0);
      expect(()=>second.save(scope,1,'review','conflict',0)).toThrow();
    }).immediate();
    expect(()=>second.save(scope,1,'review','conflict',0)).toThrow();
    expect(second.list(scope,1)).toEqual([{name:'review',text:'winner',version:1,versions:[1]}]);
  } finally { peer.close(); }
});

test('new nested root is created without following links in missing parent paths',()=>{
  using f = fixture();
  const vault = new TextVault(f.db,f.dir+'/nested/private/vault');
  vault.save(scope,1,'review','one',0);
  expect(vault.list(scope,1)[0].text).toBe('one');
  symlinkSync(f.dir,f.dir+'/link');
  expect(()=>new TextVault(f.db,f.dir+'/link/extra/vault')).toThrow();
  expect(readdirSync(f.dir)).not.toContain('extra');
});
