import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { androidUpdate } from './android-update';

test('private Android release is optional, immutable by digest and never cached', async () => {
  const root = mkdtempSync(join(tmpdir(), 'apk-'));
  try {
    expect((await androidUpdate(root, false)).status).toBe(204);
    expect((await androidUpdate(root, true)).status).toBe(404);
    const dir = join(root, 'android-updates');
    mkdirSync(dir);
    const meta = { versionCode: 12, versionName: '1.6', sha256: new Bun.CryptoHasher('sha256').update('apk').digest('hex'), size: 3 };
    const manifest = join(dir, 'current.json');
    const apk = join(dir, meta.sha256 + '.apk');
    await Bun.write(manifest, JSON.stringify({...meta, private: 'hidden'}));
    expect((await androidUpdate(root, false)).status).toBe(503);
    await Bun.write(apk, 'apk');
    const info = await androidUpdate(root, false);
    expect(await info.json()).toEqual(meta);
    const file = await androidUpdate(root, true);
    for (const response of [info, file]) expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await file.text()).toBe('apk');
    for (const invalid of [{size:4}, {sha256:'../private'}, {versionCode:0}, {versionName:'\n'}]) {
      await Bun.write(manifest, JSON.stringify({...meta, ...invalid}));
      expect((await androidUpdate(root, true)).status).toBe(503);
    }
    await Bun.write(manifest, JSON.stringify(meta));
    unlinkSync(apk);
    symlinkSync(manifest, apk);
    expect((await androidUpdate(root, true)).status).toBe(503);
  } finally { rmSync(root, {recursive:true, force:true}); }
});
