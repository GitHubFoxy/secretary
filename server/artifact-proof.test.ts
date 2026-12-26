import { expect, test } from 'bun:test';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { verifiedArtifact } from './artifact-proof';

const branch = 'review/output';
const relative = 'out/report.html';

function fixture() {
  const parent = mkdtempSync(tmpdir()+'/artifact-');
  const folder = parent+'/project';
  const tree = parent+'/other tree';
  const git = folder+'/.git';
  const admin = git+'/worktrees/other2';
  const absolute = tree+'/'+relative;
  for (const dir of [git+'/objects',git+'/refs',admin,tree+'/out']) mkdirSync(dir,{recursive:true});
  writeFileSync(git+'/HEAD','ref: refs/heads/main\n');
  writeFileSync(tree+'/.git','gitdir: '+admin+'\n');
  writeFileSync(admin+'/gitdir',tree+'/.git\n');
  writeFileSync(admin+'/commondir','../..\n');
  writeFileSync(admin+'/HEAD','ref: refs/heads/'+branch+'\n');
  writeFileSync(absolute,'x');
  return {
    parent,folder,tree,git,admin,absolute,
    verify:()=>verifiedArtifact(folder,branch,relative,absolute),
    [Symbol.dispose](){ rmSync(parent,{recursive:true}); },
  };
}

test('registered sibling, exact branch, relative path and nonempty ordinary file',()=>{
  using f = fixture();
  expect(f.verify()).toBe(true);
  expect(verifiedArtifact(f.folder,'review',relative,f.absolute)).toBe(false);
  expect(verifiedArtifact(f.folder,branch,'report.html',f.absolute)).toBe(false);
  writeFileSync(f.tree+'/summary','x');
  expect(verifiedArtifact(f.folder,branch,'summary',f.tree+'/summary')).toBe(true);
  writeFileSync(f.absolute,'');
  expect(f.verify()).toBe(false);
  unlinkSync(f.absolute);
  expect(f.verify()).toBe(false);
  mkdirSync(f.absolute);
  expect(f.verify()).toBe(false);
});

test('rejects aliases, traversal, metadata, self, nested checkouts and other parents',()=>{
  using f = fixture();
  for (const rel of ['../project/.git/HEAD','.git','out/../out/report.html','out//report.html','./out/report.html','/out/report.html'])
    expect(verifiedArtifact(f.folder,branch,rel,f.tree+'/'+rel)).toBe(false);
  for (const file of [f.folder+'/'+relative,f.parent+'/./other tree/'+relative,f.tree+'/out/../'+relative,
    f.absolute+'\0',f.absolute+'\n','other tree/'+relative])
    expect(verifiedArtifact(f.folder,branch,relative,file)).toBe(false);
  expect(verifiedArtifact(f.folder+'/.',branch,relative,f.absolute)).toBe(false);
  writeFileSync(f.tree+'/out/.git','nested');
  expect(f.verify()).toBe(false);
  unlinkSync(f.tree+'/out/.git');
  const nested = f.folder+'/nested';
  renameSync(f.tree,nested);
  writeFileSync(f.admin+'/gitdir',nested+'/.git\n');
  expect(verifiedArtifact(f.folder,branch,relative,nested+'/'+relative)).toBe(false);
});

test('reciprocal registration, direct common directory and symbolic HEAD are mandatory',()=>{
  using f = fixture();
  for (const [file,values] of [
    [f.tree+'/.git',['gitdir: ../project/.git/worktrees/other2','gitdir: '+f.admin+'/../other2','gitdir: '+f.admin+'\nextra','gitdir: '+f.admin+' ','x'.repeat(4097)]],
    [f.admin+'/gitdir',[f.folder+'/.git',f.tree+'/./.git',f.tree+'/.git\nextra']],
    [f.admin+'/commondir',[f.git,'../../','../..\nextra','../..\r']],
    [f.admin+'/HEAD',['0'.repeat(40),'ref: refs/tags/'+branch,'ref: refs/heads/'+branch+'-suffix']],
  ] as const){
    const original = file+'.saved';
    renameSync(file,original);
    expect(f.verify()).toBe(false);
    for(const value of values){
      writeFileSync(file,value+'\n');
      expect(f.verify()).toBe(false);
    }
    renameSync(original,file);
    expect(f.verify()).toBe(true);
  }
  writeFileSync(f.git+'/commondir','../..\n');
  expect(f.verify()).toBe(false);
});

test('no links in any lookup, including metadata, parent directories and the artifact',()=>{
  using f = fixture();
  for (const file of [f.folder,f.git,f.git+'/worktrees',f.admin,f.admin+'/HEAD',f.admin+'/gitdir',
    f.admin+'/commondir',f.tree,f.tree+'/.git',f.tree+'/out',f.absolute]){
    renameSync(file,file+'.real');
    symlinkSync(file+'.real',file);
    expect(f.verify()).toBe(false);
    unlinkSync(file);
    renameSync(file+'.real',file);
  }
  for(const file of [f.tree+'/.git',f.admin+'/HEAD',f.absolute]){
    linkSync(file,file+'.alias');
    expect(f.verify()).toBe(false);
    unlinkSync(file+'.alias');
  }
  expect(f.verify()).toBe(true);
});

test('a valid sibling registration from another project cannot prove this project',()=>{
  using f = fixture();
  const foreign = f.parent+'/foreign';
  const registration = foreign+'/.git/worktrees/other2';
  for (const dir of ['objects','refs','worktrees']) mkdirSync(foreign+'/.git/'+dir,{recursive:true});
  writeFileSync(foreign+'/.git/HEAD','ref: refs/heads/main\n');
  renameSync(f.admin,registration);
  writeFileSync(f.tree+'/.git','gitdir: '+registration+'\n');
  expect(verifiedArtifact(foreign,branch,relative,f.absolute)).toBe(true);
  expect(f.verify()).toBe(false);
});

test('rejects a shared symlink ancestor even if both Git pointers use the alias',()=>{
  using f = fixture();
  const alias = f.parent+'/alias';
  symlinkSync(f.parent,alias);
  writeFileSync(f.tree+'/.git','gitdir: '+alias+'/project/.git/worktrees/other2\n');
  writeFileSync(f.admin+'/gitdir',alias+'/other tree/.git\n');
  expect(verifiedArtifact(alias+'/project',branch,relative,alias+'/other tree/'+relative)).toBe(false);
});

test('rejects duplicate branch checkouts even if one registration is stale',()=>{
 using f=fixture();
 const duplicate=f.git+'/worktrees/another';
 mkdirSync(duplicate);
 writeFileSync(duplicate+'/HEAD','ref: refs/heads/'+branch+'\n');
 expect(f.verify()).toBe(false);
});
