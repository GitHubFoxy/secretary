// A Codex protocol peer. The child command runs until the test releases it.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';

const send = (data: object) => console.log(JSON.stringify(data));
const log = (event: string) => appendFileSync('steps.log', event + '\n');
const turn = {id:'active',status:'completed'};
createInterface({input:process.stdin}).on('line', async line => {
  const {id, method, params} = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({id, result:{}});
  if (method === 'account/read') return send({id, result:{account:{type:'chatgpt'}}});
  if (method.startsWith('thread/')) return send({id,result:{thread:{id:'thread'}}});
  if (method === 'turn/steer') {
    if (params.expectedTurnId !== turn.id) throw Error('wrong turn');
    log('steer ' + params.input[0].text);
    if (params.input[0].text === 'без квитанции') return;
    return send({id,result:{turnId:turn.id}});
  }
  if (method !== 'turn/start') throw Error(method);
  const text = params.input[0].text;
  log('start ' + text);
  send({id,result:{turn:{...turn,status:'inProgress'}}});
  if (text === 'долгая команда') {
    const cmd = Bun.spawn(['timeout','5','/bin/sh','-c','echo running >> steps.log; while ! test -f release; do sleep 0.05; done; echo completed >> steps.log']);
    if (await cmd.exited !== 0) throw Error('command failed');
  }
  send({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'результат'}}});
  send({method:'turn/completed',params:{turn}});
});
