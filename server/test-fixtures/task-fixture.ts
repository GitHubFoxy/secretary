import { afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../database';
import type { Turn, TurnOptions } from '../harness';
import { LiveTasks } from '../live-tasks';
import { Sessions } from '../sessions';

export function taskFixture() {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  return function setup(
    folder = mkdtempSync(join(tmpdir(), 'live-test-')),
    checkModel: (harness: string, model: string, reasoning: string) => Promise<void> = async () => {},
    onChange: () => void = () => {},
    acceptImmediately = true,
  ) {
    roots.push(folder);
    const db = openDatabase(join(folder, 'test.sqlite'));
    const calls: { options: TurnOptions; text: string; finish(ok: boolean): void }[] = [];
    const turn: Turn = (options, text) => new Promise(resolve => {
      options.onSessionId(options.resumeId ?? crypto.randomUUID());
      options.onDispatching();
      if (acceptImmediately) options.onAccepted();
      calls.push({ options, text, finish: resolve });
    });
    const events: string[] = [];
    const sessions = new Sessions(db, {
      turns: { claude: turn }, checkModel, onChange,
      onEvent(_, event) { events.push(event.type); },
    });
    sessions.load(folder);
    return { db, folder, sessions, calls, events, live: new LiveTasks(sessions, db) };
  };
}
