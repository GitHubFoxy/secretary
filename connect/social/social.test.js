import {test,expect} from 'bun:test';
import {createHash} from 'node:crypto';
import {youtubeHistory} from './youtube';
import {xBookmarks} from './x';

const redirectUri='https://callback.invalid/complete';
function setup(allowFreeRead) {
  const calls=[], replies=[];
  const adapter=xBookmarks({clientId:'fixture',redirectUri,allowFreeRead,send:async(url,options)=>{
    calls.push({url,options});
    return await replies.shift();
  }});
  function callback(link) {
    const params=new URL(link).searchParams;
    return redirectUri+'?code=fixture&state='+params.get('state');
  }
  async function authorize() {
    const link=adapter.connect();
    replies.push(Response.json({access_token:'synthetic',token_type:'bearer'}));
    expect((await adapter.complete(callback(link))).status).toBe('authorized');
    return link;
  }
  return {adapter,calls,replies,callback,authorize};
}

test('S256 with single-use state, exact callback, minimal scopes and no API read by default',async()=>{
  const {adapter,calls,replies,callback}=setup();
  const link=adapter.connect(), url=new URL(link), params=url.searchParams;
  expect(url.origin+url.pathname).toBe('https://x.com/i/oauth2/authorize');
  expect(params.get('scope')).toBe('bookmark.read tweet.read users.read');
  expect(params.get('code_challenge_method')).toBe('S256');
  const valid=callback(link);
  for(const bad of [valid.replace('callback.invalid','other.invalid'),valid+'x',valid+'&code=again',valid+'#fragment']){
    expect((await adapter.complete(bad)).status).not.toBe('authorized');
  }
  expect(calls).toHaveLength(0);
  const next=adapter.connect();
  expect((await adapter.complete(valid)).status).toBe('invalid_callback');
  replies.push(Response.json({access_token:'synthetic',token_type:'bearer'}));
  expect(await adapter.complete(callback(next))).toEqual({status:'authorized'});
  expect((await adapter.complete(callback(next))).status).toBe('invalid_callback');
  const {url:endpoint,options}=calls[0];
  expect(endpoint).toBe('https://api.x.com/2/oauth2/token');
  expect(options.redirect).toBe('error');
  expect(options.credentials).toBe('omit');
  const verifier=options.body.get('code_verifier');
  expect(createHash('sha256').update(verifier).digest('base64url')).toBe(new URL(next).searchParams.get('code_challenge'));
  expect(next.includes(verifier)).toBe(false);
  expect((await adapter.check()).status).toBe('cost_blocked');
  expect(calls).toHaveLength(1);
});

test('X check reads synthetic bookmark page, supports empty, reconnect, failed remote revoke',async()=>{
  const {adapter,calls,replies,authorize}=setup(()=>true);
  const first=await authorize();
  function page(data){
    replies.push(Response.json({data:{id:'17'}}),Response.json(data));
  }
  page({data:[{id:'24',text:'demo',extra:'ignored'}]});
  expect(await adapter.read()).toEqual({status:'ready',items:[{id:'24',text:'demo'}]});
  expect(calls[2].url).toBe('https://api.x.com/2/users/17/bookmarks?max_results=10');
  expect(calls[2].options.headers.Authorization).toBe('Bearer synthetic');
  page({meta:{result_count:0}});
  expect(await adapter.check()).toEqual({status:'ready',count:0});
  page({errors:[{}]});
  expect((await adapter.check()).status).toBe('unavailable');
  replies.push(new Response(null,{status:200}));
  expect(await adapter.reconnect()).not.toBe(first);
  expect(calls.at(-1).url).toBe('https://api.x.com/2/oauth2/revoke');
  expect(calls.at(-1).options.body.get('token')).toBe('synthetic');
  await authorize();
  replies.push(new Response(null,{status:503}));
  expect((await adapter.revoke()).status).toBe('local_only');
  expect((await adapter.read()).status).toBe('authorization_required');
});

test('X denies scope escalation, expired authorization and missing cost approval for second request',async()=>{
  const {adapter,authorize,calls,replies,callback}=setup(path=>path==='/users/me');
  replies.push(Response.json({token_type:'bearer',access_token:'fixture',scope:'tweet.write'}),new Response());
  expect((await adapter.complete(callback(adapter.connect()))).status).toBe('invalid_grant');
  await authorize();
  replies.push(Response.json({data:{id:'1'}}));
  expect((await adapter.check()).status).toBe('cost_blocked');
  expect(calls.at(-1).url).toEndWith('/users/me');
  replies.push(new Response(null,{status:401}));
  expect((await adapter.read()).status).toBe('authorization_required');
  expect((await adapter.read()).status).toBe('authorization_required');
});

test('X revoke blocks delayed response and pending callback',async()=>{
  const {adapter,authorize,replies,callback,calls}=setup(()=>true);
  const link=adapter.connect();
  await adapter.revoke();
  expect((await adapter.complete(callback(link))).status).toBe('invalid_callback');
  await authorize();
  const delayed=Promise.withResolvers();
  replies.push(delayed.promise,new Response());
  const read=adapter.read();
  await adapter.revoke();
  expect(calls[1].options.signal.aborted).toBe(true);
  delayed.resolve(Response.json({data:{id:'1'}}));
  expect(await read).toEqual({status:'revoked'});
  expect(calls).toHaveLength(3);
});

const profile={platform:'omarchy',purpose:'youtube-history',isolated:true};
test('YouTube rejects shared profiles and closes a late tab without navigation',async()=>{
  const delayed=Promise.withResolvers();
  const context={newPage:()=>delayed.promise};
  for(const override of [{isolated:false},{platform:'mac'},{purpose:'default'}]){
    expect(()=>youtubeHistory({...profile,context,...override})).toThrow('dedicated_profile_required');
  }
  const adapter=youtubeHistory({...profile,context});
  expect((await adapter.read()).status).toBe('disconnected');
  const pending=adapter.connect();
  expect((await adapter.read()).status).toBe('busy');
  await adapter.revoke();
  let closed=false;
  delayed.resolve({close:async()=>{closed=true;}});
  expect((await pending).status).toBe('revoked');
  expect(closed).toBe(true);
});

test('X late token after revoke is discarded and sent only to revocation endpoint',async()=>{
  const {adapter,replies,callback,calls}=setup();
  const late=Promise.withResolvers();
  replies.push(late.promise,new Response());
  const pending=adapter.complete(callback(adapter.connect()));
  await adapter.revoke();
  late.resolve(Response.json({token_type:'bearer',access_token:'late-fixture'}));
  expect(await pending).toEqual({status:'revoked'});
  expect(calls.at(-1).url).toBe('https://api.x.com/2/oauth2/revoke');
  expect(calls.at(-1).options.body.get('token')).toBe('late-fixture');
  expect((await adapter.check()).status).toBe('authorization_required');
});

test('YouTube revoke while closing a tab suppresses stale history',async()=>{
  const closing=Promise.withResolvers(), closed=Promise.withResolvers();
  const page={
    goto:async()=>({ok:()=>true}),url:()=> 'https://www.youtube.com/feed/history',
    waitForFunction:async()=>({jsonValue:async()=>({status:'ready',items:[{title:'fixture'}]})}),
    close:async()=>{closing.resolve();await closed.promise;}
  };
  const adapter=youtubeHistory({...profile,context:{newPage:async()=>page}});
  const check=adapter.connect();
  await closing.promise;
  const revoke=adapter.revoke();
  closed.resolve();
  await revoke;
  expect(await check).toEqual({status:'revoked',count:0});
});
