import { createHmac } from 'node:crypto';

type Kind = 'native' | 'llm' | 'asr' | 'tts';

function encode(value: object) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

// livekit-agents 1.9.7, inference/_utils.py:create_access_token.
// All four routes share one grant. Model and route restrictions stay on the Host.
export function lkToken(key: string, secret: string, kind: Kind): string {
  if (!['native', 'llm', 'asr', 'tts'].includes(kind)) throw new Error('Неизвестный вид запроса LiveKit');
  if (typeof key !== 'string' || typeof secret !== 'string' || !key.trim() || !secret.trim()) {
    throw new Error('Не заданы ключи LiveKit');
  }

  const nbf = Math.floor(Date.now() / 1000);
  const header = encode({alg:'HS256', typ:'JWT'});
  const claims = encode({iss:key, sub:'agent', nbf, exp:nbf + 600, inference:{perform:true}});
  const body = header + '.' + claims;
  return body + '.' + createHmac('sha256', secret).update(body).digest('base64url');
}
