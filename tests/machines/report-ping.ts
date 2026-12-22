// Isolated real Node and MCP on loopback. Only the two model responses are simulated.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../server/database';
import { serveMcp } from '../../server/mcp';
import { Sessions } from '../../server/sessions';
import { Nodes } from '../../server/nodes';

async function until(condition: () => boolean, stage: string) {
  const end = Date.now() + 10000;
  while (!condition()) {
    if (Date.now() > end) throw new Error(stage);
    await Bun.sleep(20);
  }
}

for (const mode of [false, true]) {
  const home = mkdtempSync(join(tmpdir(), 'report-node-'));
  const db = openDatabase(':memory:');
  const inputs: string[] = [];
  const nodes = new Nodes(db, id => { if (id) sessions.resumePending(id); });
  const sessions = new Sessions(db, {
    nodes, checkModel: async () => {}, onEvent() {}, onChange() {},
    turns: { codex: async (options, text) => {
      options.onDispatching();
      options.onAccepted();
      inputs.push(text);
      options.onEvent({type:'result', result:'NO_REPLY'});
      return true;
    }},
  });
  sessions.load(home);
  sessions.setExperimentalMode(mode);
  const mcp = serveMcp(sessions, {port:0, root:home});
  let disconnect: () => void;
  let connections = 0;
  const host = Bun.serve({
    hostname:'127.0.0.1', port:0,
    fetch(req, server) {
      if (new URL(req.url).pathname === '/node/pair') return nodes.pair(req);
      const id = nodes.authorize(req);
      if (id && server.upgrade(req, {data:{id}})) return;
      return new Response(null, {status:403});
    },
    websocket:{
      data:{} as {id:string},
      open(ws) { nodes.connect(ws.data.id, ws); connections++; disconnect = () => ws.terminate(); },
      message(ws, frame) { nodes.receive(ws.data.id, ws, frame); },
      close(ws) { nodes.disconnect(ws.data.id, ws); },
    },
  });
  const run = (args:string[], input='') => Bun.spawn([process.execPath, 'server/node-agent.ts', ...args], {
    env:{HOME:home, PATH:home, SECRETARY_HARNESSES:'codex'}, stdin:new Blob([input]), stdout:'ignore', stderr:'inherit',
  });
  let agent: ReturnType<typeof run> | undefined;
  try {
    writeFileSync(join(home, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${process.cwd()}/server/test-fixtures/fake-codex.ts" "$@"\n`, {mode:0o700});
    assert.equal(await run(['pair',String(host.url)],nodes.issue('Mac').code+'\n').exited, 0);
    agent = run(['run']);
    await until(() => nodes.list()[0]?.online, 'hello');
    const remote = await sessions.create({nodeId:nodes.list()[0].id, folder:home, harness:'codex', model:'test', reasoning:null});
    const main = sessions.get(1);
    const response = await fetch(new URL('/mcp/1',mcp.url), {
      method:'POST', headers:{authorization:'Bearer '+main.context.mcpToken,'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'send', arguments:{id:remote.id, message:'ping'}}}),
    });
    const result = (await response.json()).result;
    assert.deepEqual(JSON.parse(result.content[0].text), {id:remote.id,status:'running'});
    await until(() => remote.info.status === 'idle', 'remote final');
    disconnect!();
    await until(() => connections > 1 && nodes.list()[0].online, 'reconnect');
    assert.equal(remote.info.parent_id, null);
    assert.deepEqual(inputs, [`[report #${remote.id} codex ${home}] pong`]);
    assert.deepEqual(readFileSync(join(home,'calls.log'),'utf8').trim().split('\n').map(s=>JSON.parse(s).text), ['ping']);
    assert.deepEqual(sessions.chatHistory(1,20).filter(m=>m.kind==='report').map(m=>m.text), ['pong']);
    for (const table of ['pending_reports','pending_messages']) assert.deepEqual(db.query('SELECT * FROM '+table).all(), []);
    console.log({platform:process.platform, mode, connections, ping:1, pong:1, reports:1});
  } finally {
    if (agent) { agent.kill(); await agent.exited; }
    host.stop(true);
    mcp.stop(true);
    await until(() => !nodes.list()[0]?.online, 'shutdown');
    db.close();
    rmSync(home,{recursive:true,force:true});
  }
}
