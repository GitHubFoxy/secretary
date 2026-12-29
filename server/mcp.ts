import { mcpPort } from './config';
import { dispatcherFor, remoteTools, type McpOptions } from './mcp-dispatcher';
import { modelDetails } from './models';
import { specialistDelivery } from './persona';
import { isSpecialist, SECRETARY_ID } from './session';
import type { Sessions } from './sessions';

export { createDispatcher, issueUrl, toolsFor } from './mcp-dispatcher';

// A slow harness may keep warming the shared model cache after list returns.
function boundedCatalog(load: NonNullable<McpOptions['listModels']>): NonNullable<McpOptions['listModels']> {
  return async harness => {
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Каталог моделей не готов')), 500);
    });
    try {
      return await Promise.race([load(harness), deadline]);
    } finally {
      clearTimeout(timer!);
    }
  };
}

export function serveMcp(sessions: Sessions, options: Omit<McpOptions,'cameraFrame'> & {
  todo?: ReturnType<typeof import('./todos').todoAccess>;
  cameraFrame?: (owner:(message:object)=>void)=>Promise<string>;
} = {}) {
  const secretary = sessions.get(SECRETARY_ID);
  const listCatalog = boundedCatalog(options.listModels ?? modelDetails);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: options.port ?? mcpPort,
    async fetch(req) {
      const host = req.headers.get('host');
      if (host !== `127.0.0.1:${server.port}` || req.headers.has('origin')) return new Response('Forbidden', { status: 403 });
      const path = new URL(req.url).pathname;
      // Loopback CLI only. Never register a personal list as a tool.
      if (path === '/todo' && options.todo && req.method === 'POST') {
        const allowed = () => options.todo!.authorized(req,secretary.todoKey);
        if (!allowed()) return new Response(null,{status:403});
        try {
          const cmd = await req.json();
          if (!allowed()) return new Response(null,{status:403});
          return Response.json(options.todo.run(cmd),{headers:{'Cache-Control':'no-store'}});
        } catch (error) { return new Response(String(error),{status:400}); }
      }
      const match = /^\/mcp\/(\d+)$/.exec(path);
      if (!match || req.method !== 'POST') return new Response(null, { status: 405 });
      const callerId = match[1] ? Number(match[1]) : SECRETARY_ID;
      const authorized = () => sessions.authorizeMcp(callerId, req.headers.get('authorization'));
      if (!authorized()) return new Response('Unauthorized', { status: 401 });
      let caller;
      try { caller = sessions.get(callerId).info; } catch { return new Response('Session not found', { status: 404 }); }
      const isSecretary = caller.id === SECRETARY_ID;
      if (!isSecretary && !isSpecialist(caller) && !sessions.isGroupLead(caller) && !sessions.recallWorker(caller)) return new Response('Forbidden', { status: 403 });

      const nodeId = caller.node_id;
      const record = isSecretary && !secretary.inPilot ? secretary.delegationRecorder() : undefined;
      const source = isSecretary ? secretary.callSource : undefined;
      const restricted = isSecretary && sessions.voiceMcp;
      const accepted = isSecretary && secretary.inPilot && secretary.acceptedItem;
      const turnItem = sessions.get(callerId).jobItem;
      const msg = await req.json();
      if (!authorized()) return new Response('Unauthorized', { status: 401 });
      if (msg.id === undefined) return new Response(null, { status: 202 });
      const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: msg.id, result });
      if (msg.method === 'initialize') return ok({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'secretary', version: '0.1' } });
      const changed = () => isSecretary && (source !== secretary.callSource || restricted !== sessions.voiceMcp);
      const reauthorize = () => {
        if (['job_start','job_read'].includes(msg.params?.name) && (!turnItem || sessions.get(callerId).jobItem !== turnItem))
          throw Error('Ход изменился');
        if (!authorized() || sessions.get(callerId).info.node_id !== nodeId) throw new Error('Нет доступа к MCP');
        if (isSecretary && secretary.inPilot && (!accepted || accepted !== secretary.acceptedItem))
          throw new Error('Нет принятого хода пилота');
        if (changed()) throw new Error('Голосовой ход изменился');
      };
      const owner = source?.speechTarget?.owner;
      const {cameraFrame, ...rest} = options;
      const dispatcher = dispatcherFor(sessions, callerId, {
        ...rest, listModels: msg.params?.name === 'list' ? listCatalog : rest.listModels,
        device: owner, cameraFrame: owner && cameraFrame ? () => cameraFrame(owner) : undefined,
      }, { reauthorize });
      if (msg.method === 'tools/list') {
        const tools = changed() ? [] : dispatcher.schemas();
        if (isSecretary && !restricted && !source && !secretary.localCallDiscovery) {
          const send = tools.find(tool => tool.name === 'send');
          if (send) send.description = specialistDelivery;
        }
        return ok({ tools });
      }
      if (msg.method === 'tools/call') {
        const delegation = msg.params?.name === 'send' || msg.params?.name === 'delegate';
        try {
          reauthorize();
          if (record && delegation) secretary.beginDelegation();
          const result = await dispatcher.execute(msg.params.name, msg.params.arguments || {});
          if (record && delegation) {
            const { id, status, delivery, queueId } = result;
            // An old UUID receipt can lack a queue id. Another message may own the current thread status.
            const state = delivery ?? (queueId === undefined ? status : queueId === null ? 'uncertain'
              : sessions.get(id).deliveryStatus(queueId) ?? 'uncertain');
            record(id, state === 'cancelled' || state === 'uncertain' || state === 'queued' || state === 'dispatching' ? state : 'accepted', queueId, msg.params.arguments?.clientMessageId);
          }
          return ok({ content: [{ type: 'text', text: JSON.stringify(result) }] });
        }
        catch (error) {
          if (record && delegation) {
            const id = msg.params.arguments?.id;
            record(Number.isSafeInteger(id) && id > 0 ? id : 0, 'error', undefined, msg.params.arguments?.clientMessageId);
          }
          const text = nodeId === null ? String(error)
            : remoteTools.has(msg.params?.name) ? 'Операция Worker недоступна' : 'Неизвестный инструмент';
          return ok({ isError: true, content: [{ type: 'text', text }] });
        }
      }
      return Response.json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    },
  });
  return server;
}
