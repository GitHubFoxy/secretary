import { expect, test } from 'bun:test';
import { lkToken } from './lk-auth';

const key = 'synthetic-project';
const secret = 'synthetic-only-secret-for-local-test';
const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());

for (const kind of ['native', 'llm', 'asr', 'tts'] as const) {
  test('LiveKit ' + kind + ' — подпись HS256 и только право inference на 10 минут', async () => {
    const before = Math.floor(Date.now() / 1000);
    const token = lkToken(key, secret, kind);
    const after = Math.floor(Date.now() / 1000);
    expect(token).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    const [header, body, signature] = token.split('.');
    expect(decode(header)).toEqual({alg:'HS256', typ:'JWT'});
    const claims = decode(body);
    const {nbf} = claims;
    expect(Number.isInteger(nbf)).toBe(true);
    expect(nbf).toBeGreaterThanOrEqual(before);
    expect(nbf).toBeLessThanOrEqual(after);
    expect(claims).toEqual({iss:key, sub:'agent', nbf, exp:nbf + 600, inference:{perform:true}});

    const verificationKey = await crypto.subtle.importKey('raw', Buffer.from(secret),
      {name:'HMAC', hash:'SHA-256'}, false, ['verify']);
    expect(await crypto.subtle.verify('HMAC', verificationKey,
      Buffer.from(signature, 'base64url'), Buffer.from(header + '.' + body))).toBe(true);
  });
}

test('LiveKit отклоняет пустые ключи и неизвестный маршрут без раскрытия параметров', () => {
  expect(() => lkToken('', secret, 'llm')).toThrow(/^Не заданы ключи LiveKit$/);
  expect(() => lkToken(key, '  ', 'tts')).toThrow(/^Не заданы ключи LiveKit$/);
  // @ts-expect-error Некорректное значение от JS-клиента.
  expect(() => lkToken(key, secret, 'room')).toThrow(/^Неизвестный вид запроса LiveKit$/);
});
