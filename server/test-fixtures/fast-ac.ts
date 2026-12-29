import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Use a private, empty directory for each independent simulated unit.
export function installTestAC(dir:string) {
  const path = join(dir,'virtual ac.ts');
  writeFileSync(path, `#!${process.execPath}
const [operation,...extra] = Bun.argv.slice(2);
if (extra.length) process.exit(1);
const state = import.meta.dir+'/cooling';
if (operation==='cool') await Bun.write(state,'cool');
else if (operation==='status') {
  const power = await Bun.file(state).exists() && await Bun.file(state).text()==='cool';
  console.log(JSON.stringify({power, mode:power?'cool':'off', observedAt:Date.now()}));
} else process.exit(1);
`, {mode:0o700,flag:'wx'});
  return path;
}
