export const asrLimitMs = 60_000;
export const asrLimitBytes = 48 * asrLimitMs; // 24 kHz mono PCM16

export function decodePcm(audio: unknown, bytes: number) {
  if (typeof audio !== 'string' || !audio.length || audio.length > 64000)
    throw new Error('Некорректный размер фрагмента');
  const pcm = Buffer.from(audio, 'base64');
  if (pcm.length % 2 || pcm.toString('base64') !== audio || bytes + pcm.length > asrLimitBytes)
    throw new Error('Некорректный PCM16 или превышена длительность');
  return pcm;
}
