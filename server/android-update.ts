import { join } from 'node:path';
import { lstat } from 'node:fs/promises';

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

export async function androidUpdate(root: string, download: boolean) {
  const folder = join(root, 'android-updates');
  const manifest = Bun.file(join(folder, 'current.json'));
  const empty = (status: number) => new Response(null, { status, headers });
  try {
    if (!await manifest.exists()) return empty(download ? 404 : 204);
    if (manifest.size > 4096) return empty(503);
    const { versionCode, versionName, sha256, size } = await manifest.json();
    if (!Number.isSafeInteger(versionCode) || versionCode < 1 ||
        typeof versionName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(versionName) ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        !Number.isSafeInteger(size) || size < 1 || size > 150 * 1024 * 1024) return empty(503);

    const path = join(folder, sha256 + '.apk');
    const info = await lstat(path);
    if (!info.isFile() || info.size !== size) return empty(503);
    if (!download) return Response.json({ versionCode, versionName, sha256, size }, { headers });
    return new Response(Bun.file(path), { headers: {
      ...headers, 'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': 'attachment; filename="secretary.apk"',
    } });
  } catch {
    return empty(503);
  }
}
