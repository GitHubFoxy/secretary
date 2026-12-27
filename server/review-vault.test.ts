import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ReviewVault } from './review-vault';

const scope = 'synthetic';
const name = 'review';
const content = '---\r\nname: review\r\n---\r\nПроверь e\u0301.  \r\n';
const digest = createHash('sha256').update(Buffer.from(content)).digest('hex');
const approve = {name,decision:'approve',revision:1,version:1,digest} as const;

function fixture() {
  const db = new Database(':memory:');
  const vault = new ReviewVault(db);
  vault.propose(scope,0,name,content,0);
  return {db,vault,[Symbol.dispose](){ db.close(); }};
}

test('exact UTF-8 bytes, explicit draft identity, no draft exposure or pending replacement',()=>{
  using f = fixture();
  const {vault} = f;
  expect(vault.list(scope,0)).toEqual([{name,revision:1,active:null,content:null,versions:[],
    draft:{content,digest,version:1}}]);
  expect(vault.approved(scope,0)).toEqual([]);
  expect(()=>vault.propose(scope,0,name,'replace',1)).toThrow();
  for (const decision of ['approve','reject'] as const) {
    for (const patch of [{version:undefined},{version:2},{digest:undefined},{digest:digest.toUpperCase()},{revision:0}])
      expect(()=>vault.decide(scope,0,{...approve,decision,...patch})).toThrow();
  }
  expect(vault.approved(scope,0)).toEqual([]);
  vault.decide(scope,0,approve);
  expect(()=>vault.decide(scope,0,approve)).toThrow();
  vault.propose(scope,0,name,'not approved',2);
  expect(vault.approved(scope,0)).toEqual([{name,content,version:1}]);
  const draft = vault.list(scope,0)[0].draft!;
  expect(()=>vault.decide(scope,0,{name,decision:'restore',version:1,revision:3})).toThrow();
  vault.decide(scope,0,{name,decision:'reject',revision:3,version:2,digest:draft.digest});
  expect(vault.list(scope,0)).toEqual([{name,revision:4,active:1,content,versions:[1],draft:null}]);
  expect(()=>vault.decide(scope,0,{name,decision:'restore',version:2,revision:4})).toThrow();
  vault.propose(scope,0,name,content,4);
  expect(vault.list(scope,0)[0].draft?.version).toBe(3);
  expect(()=>vault.decide(scope,0,{...approve,revision:5})).toThrow();
});

test('revoke clears both slots and restore requires fresh approval of a new version',()=>{
  using f = fixture();
  const {vault} = f;
  vault.decide(scope,0,approve);
  vault.propose(scope,0,name,'discard',2);
  vault.decide(scope,0,{name,decision:'revoke',revision:3});
  expect(vault.list(scope,0)).toEqual([{name,revision:4,active:null,content:null,versions:[1],draft:null}]);
  expect(()=>vault.decide(scope,0,{name,decision:'restore',revision:4,version:2})).toThrow();
  vault.decide(scope,0,{name,decision:'restore',revision:4,version:1});
  expect(vault.approved(scope,0)).toEqual([]);
  expect(vault.list(scope,0)[0].draft).toEqual({content,digest,version:3});
  vault.decide(scope,0,{...approve,version:3,revision:5});
  expect(vault.list(scope,0)).toEqual([{name,revision:6,active:3,content,versions:[1,3],draft:null}]);
  expect(f.db.query('SELECT action,revision FROM review_vault_log ORDER BY id').values()).toEqual([
    ['propose',1],['approve',2],['propose',3],['revoke',4],['restore',5],['approve',6],
  ]);
});

test('independent names and scopes, stale epoch cannot read, write, decide or restore',()=>{
  using f = fixture();
  const {vault} = f;
  vault.decide(scope,0,approve);
  vault.propose(scope,0,'other','pending',0);
  vault.propose('other',0,name,content,0);
  expect(vault.approved(scope,0)).toEqual([{name,content,version:1}]);
  expect(vault.approved(scope,5)).toEqual([]);
  expect(vault.list(scope,5)).toEqual([]);
  expect(()=>vault.list(scope,0)).toThrow();
  expect(()=>vault.approved(scope,0)).toThrow();
  expect(()=>vault.propose(scope,0,name,'late',2)).toThrow();
  expect(()=>vault.decide(scope,0,{name,decision:'restore',revision:2,version:1})).toThrow();
  expect(()=>vault.decide(scope,5,{name,decision:'restore',revision:0,version:1})).toThrow();
  vault.propose(scope,5,name,'new',0);
  expect(()=>vault.decide(scope,5,approve)).toThrow();
  vault.decide('other',0,approve);
  expect(vault.approved('other',0)).toEqual([{name,content,version:1}]);
  for (const epoch of [-1,NaN,1.5,Infinity,Number.MAX_SAFE_INTEGER+1])
    expect(()=>vault.list(scope,epoch)).toThrow();
});

test('two connections enforce CAS and epoch fence persists after failed decision and restart',()=>{
  const dir = mkdtempSync(tmpdir()+'/review-vault-');
  const path = dir+'/db';
  try {
    const db = new Database(path);
    db.run('PRAGMA journal_mode=WAL');
    const peer = new Database(path);
    try {
      const first = new ReviewVault(db), second = new ReviewVault(peer);
      first.propose(scope,1,name,content,0);
      second.decide(scope,1,approve);
      expect(()=>first.decide(scope,1,{...approve,decision:'reject'})).toThrow();
      expect(()=>first.propose(scope,1,name,'lost',0)).toThrow();
      expect(first.approved(scope,1)).toEqual([{name,content,version:1}]);
      expect(()=>second.decide(scope,2,approve)).toThrow();
      expect(()=>first.approved(scope,1)).toThrow();
    } finally { peer.close(); db.close(); }
    const reopened = new Database(path);
    try {
      const vault = new ReviewVault(reopened);
      expect(()=>vault.list(scope,1)).toThrow();
      expect(vault.list(scope,2)).toEqual([]);
    } finally { reopened.close(); }
  } finally { rmSync(dir,{recursive:true}); }
});

test('damaged draft, decision, head or truncated log blocks reads and writes',()=>{
  for (const sql of [
    "UPDATE review_vault_log SET content='edited' WHERE revision=1",
    "UPDATE review_vault_log SET digest='bad' WHERE revision=1",
    "UPDATE review_vault_log SET action='reject' WHERE revision=2",
    "UPDATE review_vault_log SET content='tampered' WHERE revision=3",
    'DELETE FROM review_vault_log WHERE revision=3',
    'DELETE FROM review_vault_scopes',
    "UPDATE review_vault_scopes SET head='bad'",
  ]) {
    using f = fixture();
    f.vault.decide(scope,0,approve);
    f.vault.propose(scope,0,name,'draft',2);
    f.db.run(sql);
    expect(()=>f.vault.approved(scope,0)).toThrow();
    expect(()=>f.vault.list(scope,0)).toThrow();
    expect(()=>f.vault.propose(scope,0,'other','new',0)).toThrow();
    expect(()=>f.vault.decide(scope,0,{name,revision:3,decision:'revoke'})).toThrow();
  }
});

test('failure between log insert and head update rolls back the entire decision',()=>{
  using f = fixture();
  f.db.exec(`CREATE TRIGGER fail_head BEFORE UPDATE OF head ON review_vault_scopes
    BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`);
  expect(()=>f.vault.decide(scope,0,approve)).toThrow();
  expect(f.vault.list(scope,0)[0].revision).toBe(1);
  expect(f.vault.approved(scope,0)).toEqual([]);
  f.db.exec('DROP TRIGGER fail_head');
  f.vault.decide(scope,0,approve);
  expect(f.vault.approved(scope,0)).toEqual([{name,content,version:1}]);
});

test('UTF-8 round trip never normalizes text or silently replaces invalid input',()=>{
  using f = fixture();
  const raw = '\uFEFFПример\0🌳\n';
  f.vault.propose(scope,0,'raw',raw,0);
  const draft = f.vault.list(scope,0).find(item=>item.name==='raw')!.draft!;
  expect(draft.content).toBe(raw);
  expect(draft.digest).toBe(new Bun.CryptoHasher('sha256').update(raw).digest('hex'));
  expect(()=>f.vault.propose(scope,0,'invalid','\uD800',0)).toThrow();
});

test('restoring an older approval keeps the current one live until a new decision',()=>{
  using f = fixture();
  f.vault.decide(scope,0,approve);
  f.vault.propose(scope,0,name,'second',2);
  const second = f.vault.list(scope,0)[0].draft!;
  f.vault.decide(scope,0,{...approve,revision:3,version:2,digest:second.digest});
  f.vault.decide(scope,0,{name,decision:'restore',revision:4,version:1});
  expect(f.vault.approved(scope,0)).toEqual([{name,content:'second',version:2}]);
  f.vault.decide(scope,0,{...approve,revision:5,version:3});
  expect(f.vault.approved(scope,0)).toEqual([{name,content,version:3}]);
});
