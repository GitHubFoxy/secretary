const { execFileSync } = require('node:child_process');
const { mkdirSync, rmSync, copyFileSync, chmodSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { build } = require('electron-builder');
const version = process.env.GITHUB_REF_NAME?.replace(/^v/, '') || '0.0.0';
const runtime = 'runtime';
rmSync(runtime, {recursive:true, force:true});
mkdirSync(runtime);
const bun = join(runtime, process.platform === 'win32' ? 'bun.exe' : 'bun');
copyFileSync(execFileSync('bun', ['-e','console.log(process.execPath)'], {encoding:'utf8'}).trim(), bun);
chmodSync(bun, 0o755);
copyFileSync('../web/public/icon-512.png', join(runtime,'icon.png'));
const files = execFileSync('git', ['ls-files','-z','server'], {cwd:'..',encoding:'utf8'});
for (const file of files.split('\0')) {
  if (!file || file.includes('.test.') || file.startsWith('server/test-fixtures/')) continue;
  const target = join(runtime,file);
  mkdirSync(dirname(target), {recursive:true});
  copyFileSync(join('..',file),target);
}
execFileSync(bun,['--no-env-file','-e',"await import('./runtime/server/node-agent.ts')"]);
const config = {extraMetadata:{version}};
if (process.env.ELECTRON_BUILDER_CACHE)
  config.electronDownload = {cache:join(process.env.ELECTRON_BUILDER_CACHE,'electron')};
build({publish:'never', config}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
