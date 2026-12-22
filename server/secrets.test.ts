import { test, expect } from 'bun:test';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Secrets } from './secrets';

test('секрет сохраняется зашифрованным и не попадает в события', async () => {
  const root = await mkdtemp(join(tmpdir(), 'secretary-secret-'));
  try {
    const events: any[] = [];
    let requested = Promise.withResolvers<string>();
    const secrets = new Secrets(root, (_, event) => {
      events.push(event);
      if ('type' in event && event.type === 'secret_request' && 'id' in event)
        requested.resolve(String(event.id));
    });
    const result = secrets.request(1, 'TOKEN', 'для доступа');
    await secrets.approve(await requested.promise, 'test-secret-value');
    expect(await result).toBe('Секрет TOKEN сохранён');
    expect(await new Secrets(root).get('TOKEN')).toBe('test-secret-value');
    expect(await secrets.request(1, 'TOKEN', 'доступ')).toContain('уже сохранён');
    requested = Promise.withResolvers<string>();
    const replacement = secrets.request(1, 'TOKEN', 'обновление доступа', true);
    const rejectedId = await requested.promise;
    expect(secrets.listPending()[0]).toMatchObject({name:'TOKEN', replace:true});
    await secrets.reject(rejectedId);
    expect(await replacement).toBe('Отклонено');
    expect(await new Secrets(root).get('TOKEN')).toBe('test-secret-value');
    requested = Promise.withResolvers<string>();
    const approvedReplacement = secrets.request(1, 'TOKEN', 'обновление доступа', true);
    await secrets.approve(await requested.promise, 'replacement-value');
    expect(await approvedReplacement).toBe('Секрет TOKEN сохранён');
    expect(await new Secrets(root).get('TOKEN')).toBe('replacement-value');
    expect(JSON.stringify(events)).not.toContain('test-secret-value');
    expect(await readFile(join(root, 'secrets.json'), 'utf8')).not.toContain('test-secret-value');
    expect((await stat(join(root, 'secrets.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, 'secrets.key'))).mode & 0o777).toBe(0o600);
  } finally { await rm(root, { recursive: true, force: true }); }
});
