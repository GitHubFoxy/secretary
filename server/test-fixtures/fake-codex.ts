// A fake `codex app-server` for adapter tests: JSON-RPC over lines, logs each turn/start to calls.log in its cwd.
// LONG holds the turn until turn/interrupt; HANG never answers turn/start; a cwd containing "slow-thread" delays thread/start.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.platform === 'win32' && process.argv.includes('--hold-pipes')) {
  writeFileSync('child-heartbeat', '.');
  const end = Date.now() + 12000;
  setInterval(() => {
    if (existsSync('release-child') || Date.now() > end) {
      writeFileSync('child-done', 'done');
      process.exit(0);
    }
    appendFileSync('child-heartbeat', '.');
  }, 50);
  await new Promise(() => {});
}

const send = (message: object) => process.stdout.write(JSON.stringify(message) + '\n');
const thread = { id: 'codex-thread' };
let busy = '';
let prompt: string | undefined;
let model: string | undefined;

if (process.platform === 'win32')
  process.stdin.on('end', () => appendFileSync('eof.log', 'closed\n'));
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'skills/list') {
    const cwd = process.cwd();
    if (params.cwds[0] !== cwd) throw Error('Wrong skill directory');
    const skills = existsSync('skills.fixture.json') ? JSON.parse(readFileSync('skills.fixture.json','utf8')) : [];
    return send({id, result:{data:[{cwd,skills}]}});
  }
  if (method === 'account/read') return send({ id, result: { account: process.cwd().includes('no-auth') ? null : { type: 'chatgpt' }, requiresOpenaiAuth: true } });
  const reset = `${process.env.CODEX_HOME}/used-reset`;
  if (method === 'account/rateLimits/read' && params?.excludeResetCreditDetails === true) {
    const spent = existsSync(reset);
    return send({ id, result: { rateLimitResetCredits: { availableCount: spent ? 0 : 1, credits: null }, rateLimits: { primary: { usedPercent: spent ? 0 : 100, resetsAt: 1800000000 } } } });
  }
  if (method === 'account/rateLimitResetCredit/consume' && process.env.CODEX_HOME && params?.idempotencyKey && params.creditId === undefined) {
    if (existsSync(reset)) return send({ id, result: { outcome: readFileSync(reset, 'utf8') === params.idempotencyKey ? 'alreadyRedeemed' : 'noCredit' } });
    writeFileSync(reset, params.idempotencyKey);
    if (existsSync(`${process.env.CODEX_HOME}/drop-reset-response`)) process.exit(0);
    return send({ id, result: { outcome: 'reset' } });
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    if (method === 'thread/resume') writeFileSync('resume.json', JSON.stringify(params));
    if (method === 'thread/resume' && !params.excludeTurns && process.cwd().includes('legacy-procedure')) {
      const turns = [{ items: [
        { type: 'agentMessage', text: 'Цитата ответа' },
        { type: 'userMessage', content: [{ type: 'text', text: 'Служебное сообщение' }] },
      ] }];
      return send({ id, result: { thread: { id: params.threadId, turns } } });
    }
    prompt = params.developerInstructions;
    model = params.model;
    appendFileSync('rpc.log', JSON.stringify({ method, threadId: params.threadId ?? null }) + '\n');
    return setTimeout(() => send({ id, result: { thread, model: process.cwd().includes('refuse-model') ? 'wrong' : model } }), process.cwd().includes('slow-thread') ? 300 : 0);
  }
  if (method === 'thread/compact/start') {
    send({ id, result: {} });
    return send({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: 'compact', status: 'completed' } } });
  }
  if (method === 'turn/interrupt') {
    send({ id, result: {} });
    if (busy) send({ method: 'turn/completed', params: { turn: { id: busy, status: 'interrupted' } } });
    busy = '';
    return;
  }
  if (existsSync('priority.fixture') && (method === 'turn/start' || method === 'turn/steer')) {
    const text = params.input[0].text;
    appendFileSync('input.log', JSON.stringify({method,input:params.input}) + '\n');
    const turn = {id:'active',status:'completed'};
    const finish = () => {
      send({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'ANSWER ' + text}}});
      send({method:'turn/completed',params:{turn}});
    };
    if (method === 'turn/start') {
      send({id,result:{turn:{...turn,status:'inProgress'}}});
      if (text !== 'LONG') return finish();
      const timer = setInterval(() => {
        if (existsSync('finish')) { clearInterval(timer); finish(); }
      }, 10);
      return;
    }
    if (params.expectedTurnId !== turn.id) throw Error('wrong turn');
    const ack = () => send({id,result:{turnId:turn.id}});
    if (text !== 'gate') return ack();
    const timer = setInterval(() => {
      if (existsSync('release')) { clearInterval(timer); ack(); }
    }, 10);
    return;
  }
  if (method === 'turn/steer') {
    appendFileSync('steer.log', JSON.stringify(params) + '\n');
    const text = params.input[0].text;
    const complete = () => send({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: busy, status: 'completed' } } });
    const ack = () => send({ id, result: { turnId: busy } });
    const steerDelay = Number(process.env.FAKE_CODEX_STEER_DELAY_MS ?? 0);
    if (steerDelay > 0) return setTimeout(() => { ack(); complete(); }, steerDelay);
    if (text === 'SLOW-ACK' || text === 'SLOW-WRONG') {
      complete();
      return setTimeout(() => text === 'SLOW-ACK' ? ack() : send({id,result:{turnId:'other'}}), 350);
    }
    if (text === 'STUCK') return setTimeout(complete, 800);
    if (text === 'FOREIGN') {
      send({ method: 'turn/completed', params: { threadId: 'other', turn: { id: busy, status: 'failed' } } });
      send({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: 'old', status: 'failed' } } });
    }
    if (text === 'EOF') return process.exit(1);
    if (text === 'LATE') { complete(); return setTimeout(ack, 30); }
    if (text === 'SILENT') return complete();
    if (text === 'OLD') return send({ id, error: { code: -32601, message: 'Method not found' } });
    if (text === 'STALE') return send({ id, error: { code: -32602, message: 'turn mismatch' } });
    if (text === 'ERROR') send({ id, error: { code: -32603, message: 'Internal error' } });
    else if (text === 'WRONG') send({ id, result: { turnId: 'other' } });
    else ack();
    return complete();
  }
  if (method === 'turn/start') {
    const text: string = params.input[0].text;
    appendFileSync('calls.log', JSON.stringify({ text, thread: params.threadId, prompt, model, summary:params.summary }) + '\n');
    if (process.platform === 'win32' && text === 'INHERIT-PIPES') {
      const child = Bun.spawn([process.execPath, '--hold-pipes'], {stdio:['ignore','inherit','inherit']});
      const deadline = Date.now() + 4000;
      const ready = setInterval(() => {
        if (!existsSync('child-heartbeat')) {
          if (child.exitCode !== null || Date.now() > deadline) throw Error('Pipe holder never started');
          return;
        }
        clearInterval(ready);
        const turn = {id:'turn-1',status:'completed'};
        send({id,result:{turn}});
        send({method:'item/completed',params:{item:{type:'agentMessage',text:'ANSWER ' + text}}});
        send({method:'turn/completed',params:{turn}});
      }, 20);
      return;
    }
    if (text.includes('HANG')) return;
    const turn = { id: 'turn-1' };
    if (text.startsWith('EARLY-')) {
      const notify = (threadId: string, id: string, status: string) =>
        send({method:'turn/completed', params:{threadId, turn:{id, status}}});
      notify('other', turn.id, 'failed');
      notify(thread.id, turn.id, text.slice(6));
      notify(thread.id, 'old', 'failed');
      busy = turn.id;
      return send({id, result:{turn:{...turn, status:'inProgress'}}});
    }
    if (text === 'FAST') {
      const completed = { method: 'turn/completed', params: { turn: { ...turn, status: 'completed' } } };
      return process.stdout.write(JSON.stringify({ id, result: { turn } }) + '\n' + JSON.stringify(completed) + '\n');
    }
    send({ id, result: { turn } });
    if (text === 'STREAM') {
      const current = {threadId:thread.id, turnId:turn.id};
      const start = (phase:string) => send({method:'item/started',params:{...current,item:{type:'agentMessage', id:'reply', phase}}});
      const delta = (delta:string, changes = {}) =>
        send({method:'item/agentMessage/delta',params:{...current,itemId:'reply',delta,...changes}});
      start('commentary');
      delta('internal');
      start('final_answer');
      delta('  NO_');
      delta('REPLY');
      start('final_answer');
      delta('[rep');
      delta('ort #2 agent folder] internal');
      start('final_answer');
      delta('wrong', {turnId:'old'});
      delta('wrong', {threadId:'other'});
      delta('wrong', {itemId:'hidden'});
      delta('Первая');
      delta(' часть');
      send({method:'item/completed',params:{...current,item:{type:'agentMessage',id:'reply',phase:'final_answer',text:'Первая часть'}}});
      delta('late');
      return send({method:'turn/completed',params:{...current,turn:{...turn,status:'completed'}}});
    }
    if (text.includes('LONG')) { busy = turn.id; return; }
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: text === "ping" ? "pong" : `ANSWER ${text}` } } });
    send({ method: 'turn/completed', params: { turn: { ...turn, status: 'completed' } } });
  }
}).on('close', () => process.exit(0));
