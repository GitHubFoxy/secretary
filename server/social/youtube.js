const historyURL = 'https://www.youtube.com/feed/history';

// Runs inside the dedicated page. Only return fields displayed in the history feed.
function snapshot(expected) {
  const url = new URL(location.href);
  if (url.origin + url.pathname !== expected) return {status:'unexpected_page'};
  const visible = node => node?.checkVisibility({visibilityProperty:true}) && node.getClientRects().length;
  if (!visible(document.querySelector('ytd-masthead #avatar-btn'))) {
    return visible(document.querySelector('ytd-masthead a[href*="accounts.google.com"]'))
      ? {status:'login_required'} : null;
  }
  const feed = document.querySelector('ytd-browse[page-subtype="history"]:not([hidden])');
  if (!visible(feed)) return null;
  const items = [];
  for (const link of feed.querySelectorAll('ytd-video-renderer a#video-title, yt-lockup-view-model h3 a, a.ytShortsLockupViewModelHostEndpoint')) {
    if (!visible(link)) continue;
    const target = new URL(link.href,location.href);
    if (target.origin !== url.origin) continue;
    const id = target.pathname === '/watch' ? target.searchParams.get('v')
      : target.pathname.match(/^\/shorts\/([\w-]{11})$/)?.[1];
    const title = (link.textContent.trim() || link.getAttribute('aria-label') || '').slice(0,300);
    if (!id || !/^[\w-]{11}$/.test(id) || !title) continue;
    items.push({id,title});
    if (items.length === 20) break;
  }
  if (items.length) return {status:'ready',items};
  if (visible(feed.querySelector('ytd-message-renderer, ytd-background-promo-renderer'))) {
    return {status:'empty_or_paused',items:[]};
  }
  return null;
}

// The local profile owner supplies an existing, exclusive browser context.
// Never launch a browser, inspect other pages or close the supplied context.
export function youtubeHistory(profile) {
  if (profile?.platform !== 'omarchy' || profile.purpose !== 'youtube-history' ||
      profile.isolated !== true || !profile.context?.newPage) throw Error('dedicated_profile_required');
  const context = profile.context;
  let enabled = false;
  let current;
  async function readPage(task) {
    task.page = await context.newPage();
    if (task.revoked) return {status:'revoked'};
    const response = await task.page.goto(historyURL,{waitUntil:'domcontentloaded',timeout:15000});
    if (task.revoked) return {status:'revoked'};
    const url = new URL(task.page.url());
    if (url.origin === 'https://accounts.google.com') return {status:'login_required'};
    if (url.origin+url.pathname !== historyURL || !response?.ok()) return {status:'unexpected_page'};
    const result = await task.page.waitForFunction(snapshot,historyURL,{timeout:10000,polling:250});
    return result.jsonValue();
  }
  // Share an in-flight close between read and revoke. Keep the handle on failure.
  async function closeTab(task) {
    if (!task.page) return 'cleanup_pending';
    if (!task.closing) {
      task.closing = (async()=>{
        try {
          await task.page.close();
          return 'disconnected';
        } catch {
          return task.page.isClosed?.() ? 'disconnected' : 'cleanup_failed';
        }
      })();
    }
    const status = await task.closing;
    task.failed = status === 'cleanup_failed';
    if (!task.failed && current === task) current = undefined;
    return status;
  }
  async function read() {
    if (current?.failed) return {status:'cleanup_failed'};
    if (!enabled) return {status:'disconnected'};
    if (current) return {status:'busy'};
    const task = {};
    current = task;
    let data;
    try {
      data = await readPage(task);
    } catch {
      data = {status:'unavailable'};
    }
    if (task.page) {
      if (await closeTab(task) === 'cleanup_failed') return {status:'cleanup_failed'};
    } else if (current === task) current = undefined;
    if (task.revoked) return {status:'revoked'};
    return data;
  }
  async function check() {
    const {status,items} = await read();
    return {status,count:items?.length ?? 0};
  }
  function connect() {
    enabled = true;
    return check();
  }
  async function revoke() {
    enabled = false;
    const task = current;
    if (!task) return {status:'disconnected'};
    task.revoked = true;
    if (task.failed) { task.failed = false; task.closing = undefined; }
    return {status:await closeTab(task)};
  }
  return {connect,check,read,reconnect:connect,revoke};
}
