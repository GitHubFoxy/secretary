export function decodePcm(audio: unknown, bytes: number) {
  if (typeof audio !== 'string' || !audio.length || audio.length > 64000)
    throw new Error('Некорректный размер фрагмента');
  const pcm = Buffer.from(audio, 'base64');
  if (pcm.length % 2 || pcm.toString('base64') !== audio || bytes + pcm.length > 48000 * 60)
    throw new Error('Некорректный PCM16 или превышена длительность');
  return pcm;
}
