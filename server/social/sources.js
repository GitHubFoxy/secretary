import {xBookmarks} from './x.js';
import {youtubeHistory} from './youtube.js';

// Only trusted Host configuration can supply provider transports or a browser.
export function sources({origin, clientId, openProfile, send, allowFreeRead}) {
  const x = clientId && origin && xBookmarks({clientId,redirectUri:origin+'/connect',send,allowFreeRead});
  const cards = {
    x:{status:x ? 'disconnected' : 'not_configured'},
    youtube:{status:openProfile ? 'disconnected' : 'not_configured'}
  };
  let profile, pendingOwner;
  const running = new Map();

  async function youtube(op, task) {
    if (op === 'connect') {
      const context = await openProfile();
      profile = {context, adapter:youtubeHistory({platform:'omarchy',purpose:'youtube-history',isolated:true,context})};
      context.on('close',()=>{
        if (profile?.context === context) {
          profile = undefined;
          cards.youtube = {status:'disconnected'};
        }
      });
      if (running.get('youtube') !== task) return {status:'revoked'};
      // Keep the manual login page separate from short-lived history checks.
      profile.login = await context.newPage();
      if (running.get('youtube') !== task) return {status:'revoked'};
      await profile.login.goto('https://www.youtube.com/',{waitUntil:'domcontentloaded',timeout:15000});
      return {status:'login_required'};
    }
    const current = profile;
    if (!current) return {status:'disconnected'};
    const result = await current.adapter.connect();
    if (['ready','empty_or_paused'].includes(result.status) && current.login) {
      await current.login.close();
      current.login = undefined;
    }
    return result;
  }

  async function perform(id,op,callback,owner,task) {
    if (id === 'youtube') return youtube(op,task);
    if (op === 'connect') {
      pendingOwner = owner;
      return {status:'pending',url:x.connect()};
    }
    if (op === 'complete') return x.complete(callback);
    return x.check();
  }

  async function action(id,op,callback,owner) {
    const card = cards[id];
    if (card.status === 'not_configured') return card;
    const previous = running.get(id);
    if (op === 'revoke') {
      if (previous?.revoking) return previous.done;
      const task = {revoking:true};
      running.set(id,task);
      task.done = (async()=>{
        try {
          if (id === 'x') {
            pendingOwner = undefined;
            cards.x = await x.revoke();
          } else {
            // A launch may still be acquiring its context. Close only ours.
            if (!profile) await previous?.done;
            await profile?.adapter.revoke();
            await profile?.context.close();
            profile = undefined;
            cards.youtube = {status:'disconnected'};
          }
        } catch { cards[id] = {status:'cleanup_failed'}; }
        finally { running.delete(id); }
        return cards[id];
      })();
      return task.done;
    }
    if (previous || card.status === 'cleanup_failed' || card.status === 'local_only') return card;
    if (op === 'connect' && card.status !== 'disconnected') return card;
    if (op === 'complete' && (id !== 'x' || card.status !== 'pending' || pendingOwner !== owner)) return card;
    if (op === 'check' && ['pending','disconnected'].includes(card.status)) return card;
    const task = {};
    running.set(id,task);
    task.done = perform(id,op,callback,owner,task).catch(()=>({status:'unavailable'})).then(result=>{
      if (running.get(id) !== task) return {status:'revoked'};
      running.delete(id);
      if (id === 'youtube' && !profile && result.status !== 'unavailable') return cards.youtube;
      const {url,...state} = result;
      if (state.status !== 'invalid_callback') cards[id] = state;
      return result;
    });
    return task.done;
  }

  return async (request,identity)=>{
    const from = request.headers.get('origin');
    if (!identity || request.method !== 'POST' || from !== 'https://'+new URL(request.url).host ||
        (origin && origin !== from) || request.headers.get('content-type') !== 'application/json')
      return new Response(null,{status:403});
    const size = Number(request.headers.get('content-length'));
    if (!size || size > 4096) return new Response(null,{status:413});
    const body = await request.json().catch(()=>null);
    const reply = data=>Response.json(data,{headers:{'Cache-Control':'no-store'}});
    if (body?.op === 'state') return reply(cards);
    if (!['x','youtube'].includes(body?.id) || !['connect','complete','check','revoke'].includes(body.op))
      return new Response(null,{status:400});
    return reply(await action(body.id,body.op,body.callback,identity));
  };
}

export function hostSources(env) {
  const origin = env.SECRETARY_SOURCES_ORIGIN;
  if (!origin || !origin.startsWith('https://') || URL.parse(origin)?.origin !== origin) return sources({});
  const playwright = env.SECRETARY_OMARCHY_PLAYWRIGHT;
  const openProfile = process.platform === 'linux' && playwright?.startsWith('/') && (async()=>{
    const {chromium} = await import(playwright);
    // Empty userDataDir creates a new, temporary profile for this connection.
    return chromium.launchPersistentContext('',{executablePath:'/usr/bin/chromium',
      headless:false,chromiumSandbox:true,serviceWorkers:'block'});
  });
  return sources({origin,openProfile,clientId:env.SECRETARY_X_CLIENT_ID});
}
