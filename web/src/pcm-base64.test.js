import {expect, test} from 'bun:test';
import {decodePCM, encodePCM} from './pcm-base64.js';

test('PCM round trips odd chunks, large packets and views without adjacent bytes', () => {
  const input = Uint8Array.from({length:200008}, (_,i) => i % 256);
  for (const n of [0,1,2,1200,8193,200000]) {
    const bytes = input.subarray(5,5+n);
    const encoded = encodePCM(bytes);
    expect(encoded).toBe(Buffer.from(bytes).toString('base64'));
    expect(Buffer.from(decodePCM(encoded)).equals(Buffer.from(bytes))).toBe(true);
  }
});
