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
function run(text: string, { resumeId = null as string | null, folder = 'f', compact = false, systemPrompt = undefined as string | undefined } = {}) {
  const dir = join(root, `${folder}-${++folders}`);
  mkdirSync(dir);
  const interrupt = new AbortController(), stop = new AbortController();
  const log: string[] = [];
  const events: any[] = [];
  const result = agyTurn({
    folder: dir, model: 'gemini-4-neon-high', reasoning: null, resumeId, compact, systemPrompt,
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
  expect(t.calls()[0]).toMatchObject({ setup: 'resume', sessionId: 'agy-old', mcpServers: [] });
  expect(t.calls().filter(call => call.text)[0]).toMatchObject({ text: 'привет', session: 'agy-old', model: 'gemini-4-neon-high' });
});

test('agy: системный промпт и MCP уходят в session/new и resume', async () => {
  const t = run('привет', { systemPrompt: 'ПРАВИЛА' });
  expect(await t.result).toBe(true);
  expect(t.calls()[0]).toMatchObject({ setup: 'new', systemPrompt: 'ПРАВИЛА' });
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
