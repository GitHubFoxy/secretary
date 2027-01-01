import {shop} from './agent';
import {phone} from './phone';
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
for (const name of Object.keys(adapters) as (keyof typeof adapters)[]) {
  adapters[name] = async (options,text,images) => {
    const {mcpUrl,mcpToken,interrupt,stop} = options;
    if (!options.secretary || !mcpUrl || !mcpToken || images.length) return false;
    const signal = AbortSignal.any([interrupt,stop]);
    options.onDispatching();
    if (!options.resumeId) options.onSessionId(crypto.randomUUID());
    options.onAccepted();
    const scenario = process.env.SECRETARY_TEST_PHONE === "1" ? phone : shop;
    const answer = await scenario(text, async args => {
      signal.throwIfAborted();
      const response = await fetch(mcpUrl, {
        method:'POST', signal, headers:{authorization:'Bearer ' + mcpToken, 'content-type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0', id:crypto.randomUUID(), method:'tools/call',
          params:{name:'android_action', arguments:args}}),
      });
      if (!response.ok) throw Error('MCP HTTP ' + response.status);
      const {result} = await response.json();
      const data = result.isError ? {status:'error'} : JSON.parse(result.content[0].text);
      const {registration,screen,...observed} = data;
      console.log(JSON.stringify({action:args.action,element:args.element,observed}));
      return data;
    });
    if (signal.aborted) return false;
    options.onEvent({type:'result',result:'Демо Lab · '+answer});
    return true;
  };
}
await import('../../server/index');
console.log('Код сопряжения', createCode());
