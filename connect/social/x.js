import {createHash,randomBytes} from 'node:crypto';

const scopes = ['bookmark.read','tweet.read','users.read'];
const api = 'https://api.x.com/2';
const random = () => randomBytes(32).toString('base64url');

// Public client. The local caller owns the registered callback and the API cost policy.
export function xBookmarks({clientId,redirectUri,allowFreeRead,send=fetch}) {
  const redirect = new URL(redirectUri);
  if (!clientId || redirect.protocol !== 'https:' || redirect.username || redirect.password ||
      redirect.search || redirect.hash || redirect.href !== redirectUri) throw Error('invalid_client');
  let pending, access, active;
  // Aborting a token request cannot undo issuance at the provider.
  let unconfirmed = false;
  function connect() {
    if (active || access) throw Error('disconnect_first');
    if (unconfirmed) throw Error('remote_revocation_unconfirmed');
    const verifier = random();
    pending = {verifier,state:random(),expires:Date.now()+300000};
    const params = new URLSearchParams({
      response_type:'code',client_id:clientId,redirect_uri:redirectUri,scope:scopes.join(' '),
      state:pending.state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method:'S256'
    });
    return 'https://x.com/i/oauth2/authorize?'+params;
  }
  function request(path,options,signal) {
    const timeout = AbortSignal.timeout(15000);
    return send(api+path,{...options,credentials:'omit',cache:'no-store',redirect:'error',
      signal:signal ? AbortSignal.any([signal,timeout]) : timeout});
  }
  function post(path,params,signal) {
    return request('/oauth2/'+path,{method:'POST',body:new URLSearchParams({...params,client_id:clientId})},signal);
  }
  async function release(token) {
    unconfirmed = true;
    try {
      if ((await post('revoke',{token,token_type_hint:'access_token'})).ok) unconfirmed = false;
    } catch { /* No confirmation from the provider. */ }
    return !unconfirmed;
  }
  async function complete(callback) {
    let url;
    try { url = new URL(callback); } catch { return {status:'invalid_callback'}; }
    const query = url.searchParams;
    if (!pending || url.origin+url.pathname !== redirectUri || url.username || url.password || url.hash ||
        query.getAll('state').length !== 1 || query.get('state') !== pending.state) return {status:'invalid_callback'};
    const attempt = pending;
    pending = undefined;
    if (Date.now() >= attempt.expires || query.has('error') || query.getAll('code').length!==1 || !query.get('code'))
      return {status:'authorization_required'};
    const task = active = new AbortController();
    unconfirmed = true;
    try {
      const response = await post('token',{grant_type:'authorization_code',code:query.get('code'),
        code_verifier:attempt.verifier,redirect_uri:redirectUri},task.signal);
      const data = await response.json();
      if (!response.ok) {
        if ([400,401].includes(response.status) && typeof data?.error === 'string' && !data.access_token) {
          unconfirmed = false;
          return {status:'authorization_required'};
        }
        return {status:'local_only'};
      }
      const token = data?.access_token;
      if (typeof token !== 'string' || !token) return {status:'local_only'};
      const granted = new Set(String(data.scope ?? scopes.join(' ')).split(' '));
      if (active !== task || String(data.token_type).toLowerCase() !== 'bearer' ||
          granted.size !== scopes.length || !scopes.every(scope=>granted.has(scope))) {
        if (!await release(token)) return {status:'local_only'};
        return {status:active === task ? 'invalid_grant' : 'revoked'};
      }
      unconfirmed = false;
      access = token;
      return {status:'authorized'};
    } catch { return {status:'local_only'}; }
    finally { if (active === task) active = undefined; }
  }
  async function read() {
    if (!access) return {status:'authorization_required'};
    if (active) return {status:'busy'};
    const task = active = new AbortController();
    async function get(path) {
      if (allowFreeRead?.(path) !== true) return {status:'cost_blocked'};
      const response = await request(path,{headers:{Authorization:'Bearer '+access}},task.signal);
      if (active !== task) return {status:'revoked'};
      if (response.status === 401) {
        access = undefined;
        return {status:'authorization_required'};
      }
      if (!response.ok) return {status:response.status===429 ? 'rate_limited' : 'unavailable'};
      const body = await response.json();
      if (active !== task) return {status:'revoked'};
      return body?.errors?.length ? {status:'unavailable'} : {body};
    }
    try {
      const me = await get('/users/me');
      if (active !== task) return {status:'revoked'};
      if (me.status) return me;
      const id = me.body?.data?.id;
      if (typeof id !== 'string' || !/^\d+$/.test(id)) return {status:'unavailable'};
      const page = await get('/users/'+id+'/bookmarks?max_results=10');
      if (active !== task) return {status:'revoked'};
      if (page.status) return page;
      const rows = page.body?.data ?? (page.body?.meta?.result_count === 0 ? [] : null);
      if (!Array.isArray(rows) || rows.some(row=>typeof row?.id !== 'string' || !/^\d+$/.test(row.id) ||
          typeof row.text !== 'string')) return {status:'unavailable'};
      return {status:'ready',items:rows.slice(0,10).map(({id,text})=>({id,text}))};
    } catch { return {status:active === task ? 'unavailable' : 'revoked'}; }
    finally { if (active === task) active = undefined; }
  }
  async function check() {
    const {status,items} = await read();
    return {status,count:items?.length ?? 0};
  }
  async function revoke() {
    pending = undefined;
    active?.abort();
    active = undefined;
    const token = access;
    access = undefined;
    if (token) await release(token);
    return {status:unconfirmed ? 'local_only' : 'disconnected'};
  }
  async function reconnect() {
    const result = await revoke();
    if (result.status === 'local_only') throw Error('remote_revocation_unconfirmed');
    return connect();
  }
  return {connect,complete,read,check,reconnect,revoke};
}
