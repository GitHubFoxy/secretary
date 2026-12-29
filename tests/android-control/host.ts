// Run in a disposable network namespace. The keyboard replaces the model only.
import { realpathSync } from 'node:fs';
import { networkInterfaces, homedir } from 'node:os';

if (Object.values(networkInterfaces()).flat().some(address => !address?.internal))
  throw Error('Запустите стенд в отдельном сетевом пространстве только с loopback');
const home = realpathSync(homedir());
if (!/^\/tmp\/secretary-control-[a-zA-Z0-9]{8}$/.test(home))
  throw Error('Запустите с отдельным HOME в /tmp/secretary-control-XXXXXXXX');
process.chdir(home);
Object.assign(process.env, {
  SECRETARY_PORT:'18430', SECRETARY_MCP_PORT:'18431', SECRETARY_PREVIEW_PORT:'18432',
});
const {adapters} = await import('../../server/adapters');
const {createCode} = await import('../../server/auth');
let active = false;
for (const name of Object.keys(adapters) as (keyof typeof adapters)[]) {
  adapters[name] = async options => {
    if (active || !options.secretary || !options.mcpUrl || !options.mcpToken) return false;
    active = true;
    options.onDispatching();
    options.onAccepted();
    console.log('Введите JSON для android_action, пустая строка завершит ход');
    try {
      for await (const line of console) {
        if (!line || options.interrupt.aborted || options.stop.aborted) break;
        try {
          const args = JSON.parse(line);
          if (args.action !== 'capabilities' && args.target !== 'rostics_demo') throw Error('Только демо');
          const response = await fetch(options.mcpUrl, {
            method:'POST', headers:{authorization:'Bearer ' + options.mcpToken, 'content-type':'application/json'},
            body:JSON.stringify({jsonrpc:'2.0', id:crypto.randomUUID(), method:'tools/call',
              params:{name:'android_action', arguments:args}}),
          });
          if (!response.ok) throw Error('MCP HTTP ' + response.status);
          console.log((await response.json()).result.content[0].text);
        } catch (error) { console.error(String(error)); }
      }
      return true;
    } finally { active = false; }
  };
}
await import('../../server/index');
console.log('Код сопряжения', createCode());
