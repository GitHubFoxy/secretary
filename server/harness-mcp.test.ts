import { test, expect } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';
import { ExternalMcp } from './external-mcp';
import { Secrets } from './secrets';
import { Sessions } from './sessions';
import { claudeLaunch } from './claude';
import { codexLaunch } from './codex';
import { opencodeLaunch, opencodeServers } from './opencode';
import { agyLaunch, agyServers } from './agy';
import { agyLaunch, agyServers } from './agy';
import type { TurnOptions } from './harness';

const parallel = {
  name: 'parallel', enabled: true, roles: ['secretary', 'specialist'],
  type: 'http', url: 'https://mcp.parallel.ai/mcp?tools=web_search,web_fetch',
  headers: { Authorization: 'Bearer ${secret:PARALLEL_API_KEY}' },
};
const specialistOnly = { name: 'specialist_only', enabled: true, roles: ['specialist'], type: 'http', url: 'https://example.org/specialist', headers: {} };
const workerOnly = { name: 'worker_only', enabled: true, roles: ['worker'], type: 'stdio', command: 'example', args: [], env: {} };
const disabled = { name: 'disabled', enabled: false, roles: ['worker', 'specialist'], type: 'http', url: 'https://example.org/disabled', headers: {} };
const unallowed = { name: 'unallowed', enabled: true, roles: ['secretary'], type: 'http', url: 'https://example.org/unallowed', headers: { Authorization: '${secret:MISSING}' } };

type Capture = { options: TurnOptions; names: string[]; config: string; env: NodeJS.ProcessEnv };
for (const harness of ['claude', 'codex', 'opencode', 'agy'] as const) {
  test(`${harness}: роли Session управляют конфигурацией внешних MCP при запуске`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'secretary-harness-mcp-'));
    const db = openDatabase(':memory:');
    try {
      const registry = new ExternalMcp(root);
      await new Secrets(root).set('PARALLEL_API_KEY', 'test-key');
      registry.save([parallel, specialistOnly, workerOnly, disabled, unallowed]);
      let receive!: (value: Capture) => void;
      let fail!: (error: Error) => void;
      const sessions = new Sessions(db, {
        turns: { [harness]: async options => {
          let names: string[], config: string, env: NodeJS.ProcessEnv;
          if (harness === 'claude') {
            const launch = await claudeLaunch(options);
            const denied = launch.args.indexOf('--disallowedTools');
            expect(launch.args.slice(denied + 1, launch.args.indexOf('--model'))).toEqual(expect.arrayContaining(['Agent', 'Task', 'WebSearch']));
            env = launch.env;
            config = launch.args[launch.args.indexOf('--mcp-config') + 1] ?? '{}';
            names = Object.keys(JSON.parse(config).mcpServers ?? {});
          } else if (harness === 'codex') {
            const launch = await codexLaunch(options);
            env = launch.env;
            config = launch.args.join(' ');
            names = [...config.matchAll(/mcp_servers\.([\w-]+)\./g)].map(match => match[1]);
          } else {
            const launch = harness === 'opencode' ? await opencodeLaunch(options) : await agyLaunch(options);
            env = launch.env;
            const servers = harness === 'opencode' ? opencodeServers(options, launch.prepared) : agyServers(options, launch.prepared);
            names = servers.map(server => server.name);
            config = JSON.stringify(servers);
          }
          options.onDispatching(); options.onAccepted();
          receive({ options, names: [...new Set(names)], config, env });
          return true;
        } },
        checkModel: async () => {}, onEvent(_, event) { if (event.type === 'error') fail(new Error(event.message)); }, onChange() {},
      });
      sessions.load(root);
      const settings = { harness, model: 'model', reasoning: null, folder: root };
      const specialist = await sessions.create({ ...settings, parentId: 1 });
      const worker = await sessions.create({ ...settings, parentId: specialist.id });
      const launch = async (session: typeof worker) => {
        const result = new Promise<Capture>((resolve, reject) => { receive = resolve; fail = reject; });
        session.send('задача');
        const value = await result;
        if (harness === 'codex') {
          expect(value.config).toContain('-c agents.enabled=false');
          expect(value.config).toContain('-c features.multi_agent=false');
          expect(value.config).toContain('-c features.multi_agent_v2=false');
        }
        await Bun.sleep(0);
        return value;
      };

      const before = await launch(worker);
      expect(before.options.mcpRole).toBe('worker');
      expect(before.options.mcpRoot).toBe(root);
      expect(before.options.mcpUrl).toContain('/mcp/' + worker.id);
      expect(before.options.mcpToken).toBeTruthy();
      expect(sessions.authorizeMcp(worker.id, `Bearer ${specialist.context.mcpToken}`)).toBe(false);
      expect(before.names.sort()).toEqual(['secretary', 'worker_only']);

      registry.save([{ ...parallel, roles: [...parallel.roles, 'worker'] }, specialistOnly, workerOnly, disabled, unallowed]);
      const after = await launch(worker);
      expect(after.options.mcpToken).not.toBe(before.options.mcpToken);
      expect(after.names.sort()).toEqual(['parallel', 'secretary', 'worker_only']);
      expect(after.config).toContain(parallel.url);
      if (harness === 'opencode' || harness === 'agy') {
        const entry = JSON.parse(after.config).find((server: any) => server.name === 'parallel');
        expect(entry).toEqual({ name: 'parallel', type: 'http', url: parallel.url, headers: [{ name: 'Authorization', value: 'Bearer test-key' }] });
      } else {
        const key = harness === 'claude'
          ? JSON.parse(after.config).mcpServers.parallel.headers.Authorization.match(/^\$\{(.+)\}$/)?.[1]
          : after.config.match(/mcp_servers\.parallel\.env_http_headers\.Authorization="([^"]+)"/)?.[1];
        expect(key).toBeTruthy();
        expect(after.env[key]).toBe('Bearer test-key');
        expect(after.config).not.toContain('test-key');
      }

      const spec = await launch(specialist);
      expect(spec.options.mcpRole).toBe('specialist');
      expect(spec.options.mcpToken).toBeTruthy();
      expect(sessions.authorizeMcp(specialist.id, `Bearer ${spec.options.mcpToken}`)).toBe(true);
      expect(spec.names.sort()).toEqual(['parallel', 'secretary', 'specialist_only']);
      expect(spec.config).toContain(parallel.url);
      expect(spec.config).toContain(spec.options.mcpUrl!);

      await new Secrets(root).set('MISSING', 'test-value');
      const secretary = await launch(sessions.get(1));
      expect(secretary.options.mcpRole).toBe('secretary');
      expect(secretary.names.sort()).toEqual(['parallel', 'secretary', 'unallowed']);
      expect(secretary.config).toContain(parallel.url);
    } finally {
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
