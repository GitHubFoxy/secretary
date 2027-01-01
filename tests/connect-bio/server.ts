import {createPublicKey, randomBytes, verify} from 'node:crypto';

const origin = 'http://localhost:17884';
type Action = 'bind' | 'login';
type RequestData = {origin:string, action:Action, challenge:string, expiresAt:number, device:string};

export function payload(r: RequestData) {
  return Buffer.from(['SecretaryConnect/v1',r.action,r.origin,r.device,r.challenge,r.expiresAt].join('\n'));
}

// One synthetic owner in a fresh, isolated test namespace. Never creates a real session.
export class TestApprovals {
  private publicKey?: string;
  private pending?: RequestData;

  issue(now = Date.now()) {
    const action = this.publicKey ? 'login' : 'bind';
    this.pending = {origin,action,challenge:randomBytes(32).toString('base64url'),expiresAt:now + 90_000,
      device:action === 'bind' ? 'Android 15' : 'Firefox (Linux)'};
    return {...this.pending};
  }

  consume(input: {challenge:string, publicKey?:string, signature?:string}, now = Date.now()) {
    const r = this.pending;
    if (!r || r.challenge !== input?.challenge) return 'stale';
    this.pending = undefined; // Consume before verification, including cancellation and malformed proofs.
    if (r.expiresAt <= now) return 'expired';
    const {publicKey, signature} = input;
    if (publicKey == null && signature == null) return 'cancelled';
    if (typeof publicKey !== 'string' || typeof signature !== 'string' || publicKey.length > 160 ||
        signature.length > 100 || (this.publicKey && this.publicKey !== publicKey)) return 'invalid';
    try {
      const key = createPublicKey({type:'spki',format:'der',key:Buffer.from(publicKey,'base64url')});
      const proof = Buffer.from(signature,'base64url');
      if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
          key.export({type:'spki',format:'der'}).toString('base64url') !== publicKey ||
          proof.toString('base64url') !== signature || !verify('sha256',payload(r),key,proof)) return 'invalid';
    } catch { return 'invalid'; }
    if (r.action === 'bind') this.publicKey = publicKey;
    return r.action === 'bind' ? 'bound' : 'approved';
  }
}

if (import.meta.main) {
  const approvals = new TestApprovals();
  Bun.serve({hostname:'127.0.0.1',port:17884,maxRequestBodySize:2048,async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.headers.get('host') !== 'localhost:17884') return new Response(null,{status:403});
    if (req.method === 'GET' && path === '/health')
      return Response.json({app:'secretary'},{headers:{'Access-Control-Allow-Origin':'https://localhost'}});
    if (req.method === 'GET' && path === '/') return new Response(Bun.file(import.meta.dir+'/index.html'),
      {headers:{'Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"}});
    if (req.method !== 'POST' || req.headers.get('origin') !== origin ||
        req.headers.get('content-type') !== 'application/json') return new Response(null,{status:403});
    if (path === '/request') {
      const r = approvals.issue();
      console.log(JSON.stringify({event:'issued',action:r.action,device:r.device}));
      return Response.json(r);
    }
    if (path === '/finish') {
      const status = approvals.consume(await req.json().catch(()=>null));
      console.log(JSON.stringify({event:'finish',status}));
      return Response.json({status});
    }
    return new Response(null,{status:404});
  }});
}
