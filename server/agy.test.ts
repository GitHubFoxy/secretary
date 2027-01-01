import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agyTurn } from './opencode';
import { slashCommands } from './commands';
import { harnessTiming, type Turn } from './harness';
import { modelDetails } from './models';

const root = mkdtempSync(join(tmpdir(), 'secretary-agy-'));
const bin = join(root, 'bin');
mkdirSync(bin);
writeFileSync(join(bin, 'agy'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, 'test-fixtures', 'fake-agy.ts'))} "$@"\n`);
chmodSync(join(bin, 'agy'), 0o755);
const previousPath = process.env.PATH;
process.env.PATH = `${bin}:${previousPath}`;
harnessTiming.interruptDeadlineMs = 300;
afterAll(() => {
  process.env.PATH = previousPath;
  rmSync(root, { recursive: true, force: true });
});

let folders = 0;
function run(text: string, { resumeId = null as string | null, folder = 'f', compact = false, systemPrompt = undefined as string | undefined, reasoning = null as string | null, mcpUrl = undefined as string | undefined, version = undefined as string | undefined } = {}) {
  if (version === undefined) delete process.env.FAKE_AGY_VERSION; else process.env.FAKE_AGY_VERSION = version;
  const dir = join(root, `${folder}-${++folders}`);
  mkdirSync(dir);
  const interrupt = new AbortController(), stop = new AbortController();
  const log: string[] = [];
  const events: any[] = [];
  const result = agyTurn({
    folder: dir, model: 'gemini-4-neon-high', reasoning, resumeId, compact, systemPrompt, mcpUrl, mcpToken: mcpUrl ? 'secret-token' : undefined,
    interrupt: interrupt.signal, stop: stop.signal,
    onSessionId: id => log.push(`session ${id}`),
    onEvent: event => { events.push(event); if (typeof event.text === 'string') log.push(event.text); },
    onDispatching: () => log.push('dispatching'),
    onAccepted: () => log.push('accepted'),
  }, text, []);
  const calls = () => existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { result, log, events, calls, interrupt, stop, dir };
}
const until = async (check: () => boolean) => { for (let i = 0; !check(); i++) { if (i > 400) throw new Error('timeout'); await Bun.sleep(10); } };

test('agy: ход отдаёт ответ, принимает сообщение один раз и продолжает сессию', async () => {
  const t = run('привет', { resumeId: 'agy-old' });
  expect(await t.result).toBe(true);
  expect(t.log.filter(entry => !entry.startsWith('session'))).toEqual(['dispatching', 'accepted', 'ANSWER привет']);
  expect(t.calls()[0]).toMatchObject({ setup: 'resume', sessionId: 'agy-old', mcpServers: [], matcher: '^invoke_subagent$' });
  expect(t.calls().filter(call => call.text)[0]).toMatchObject({ text: 'привет', session: 'agy-old', model: 'gemini-4-neon-high' });
});

test('agy: системный промпт и MCP уходят в session/new и resume', async () => {
  const t = run('привет', { systemPrompt: 'ПРАВИЛА', mcpUrl: 'http://127.0.0.1/mcp' });
  expect(await t.result).toBe(true);
  expect(t.calls()[0].systemPrompt).toContain('Не запускай нативных субагентов');
  expect(t.calls()[0]).toMatchObject({ setup: 'new', matcher: '^invoke_subagent$', systemPrompt: expect.stringContaining('ПРАВИЛА'), mcpServers: [{ name: 'secretary', type: 'http', url: 'http://127.0.0.1/mcp' }] });

  const old = run('привет', { mcpUrl: 'http://127.0.0.1/mcp', version: '1.5.30' });
  await expect(old.result).rejects.toThrow('обновите AGY до версии 1.5.31');
  expect(old.calls()).toEqual([]);
  expect(old.log).not.toContain('dispatching');

  const unknown = run('привет', { mcpUrl: 'http://127.0.0.1/mcp', version: 'unknown' });
  await expect(unknown.result).rejects.toThrow('обновите AGY до версии 1.5.31');
  expect(unknown.calls()).toEqual([]);

  const noMcp = run('привет', { version: '1.5.30' });
  expect(await noMcp.result).toBe(true);
  expect(noMcp.calls()[0]).toMatchObject({ setup: 'new', mcpServers: [] });
});

test('agy: прерывание завершает долгий ход и отменяет зависший после дедлайна', async () => {
  const long = run('LONG');
  await until(() => long.log.includes('accepted'));
  long.interrupt.abort();
  expect(await long.result).toBe(false);

  const hang = run('HANG');
  await until(() => hang.calls().some(call => call.text));
  hang.interrupt.abort();
  await expect(hang.result).rejects.toThrow();
  expect(hang.log).not.toContain('accepted');
  expect(hang.log).toContain('dispatching');
});

test('agy: запрос разрешения получает cancelled, в том числе после отмены', async () => {
  const t = run('PERM');
  expect(await t.result).toBe(true);
  expect(t.calls().find(call => 'permission' in call)?.permission).toEqual({ outcome: 'cancelled' });

  const aborted = run('PERM_HANG');
  await until(() => aborted.calls().some(call => call.text));
  aborted.interrupt.abort();
  expect(await aborted.result).toBe(false);
  await until(() => aborted.calls().some(call => 'permission' in call));
  expect(aborted.calls().find(call => 'permission' in call)?.permission).toEqual({ outcome: 'cancelled' });
});

test('agy: отмена во время initialize не запускает session/new', async () => {
  const t = run('привет', { folder: 'slow-init' });
  await until(() => existsSync(join(t.dir, 'initialize.log')));
  t.interrupt.abort();
  expect(await t.result).toBe(false);
  expect(t.calls()).toEqual([]);
});

test('agy: отмена между настройками сессии не отправляет следующую', async () => {
  const t = run('привет', { folder: 'slow-config', reasoning: 'high' });
  await until(() => t.calls().some(call => call.config === 'model'));
  t.interrupt.abort();
  expect(await t.result).toBe(false);
  expect(t.calls().some(call => call.config === 'thought_level')).toBe(false);
});

test('agy без входа просит выполнить agy login, падение показывает stderr', async () => {
  const noAuth = run('привет', { folder: 'no-auth' });
  await expect(noAuth.result).rejects.toThrow('agy login');

  const crash = run('CRASH');
  await expect(crash.result).rejects.toThrow('Antigravity CLI завершился с кодом 1: connection refused');
});

test('agy: compact отправляет /compact и завершается по end_turn', async () => {
  const t = run('/compact', { resumeId: 'agy-old', compact: true });
  expect(await t.result).toBe(true);
  expect(t.log).toContain('dispatching');
  expect(t.log).toContain('accepted');
  expect(t.calls().filter(call => call.text)).toMatchObject([{ text: '/compact', session: 'agy-old' }]);
});

test('agy: команды загружаются через ACP, модели — через agy models', async () => {
  const dir = join(root, `commands-${++folders}`);
  mkdirSync(dir);
  expect(await slashCommands('agy', dir)).toEqual([{ name: 'review', description: 'review changes' }]);
  expect((await modelDetails('agy', true)).map(model => model.id)).toEqual(['gemini-4-neon-high', 'gemini-4-hydrogen-medium', 'gemini-pro-orchestrator']);
});
