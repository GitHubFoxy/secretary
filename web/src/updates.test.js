import { expect, test } from 'bun:test';
import { createUpdateChecker, takeUpdate, prepareUpdate, switchDocument } from './updates.js';

function setup() {
  const values = new Map(), navigations = [];
  const storage = () => ({
    getItem:key => values.get(key) ?? null,
    setItem:(key, value) => values.set(key, value),
    removeItem:key => values.delete(key),
  });
  const options = {
    currentVersion:'a', fetchVersion:async () => 'b', isBusy:() => false,
    prepare:async () => true, snapshot:() => ({selected:12, draft:'abc'}),
    replace:version => navigations.push(version), storage,
  };
  return {options, navigations, storage};
}

test('one switch, one handoff scoped to this tab and build', async () => {
  const {options, navigations, storage} = setup();
  const checker = createUpdateChecker(options);
  await Promise.all([checker.check(), checker.check()]);
  await checker.check();
  expect(navigations).toEqual(['b']);
  const url = new URL('https://localhost/?update=b');
  expect(takeUpdate('b', url, storage)).toEqual(options.snapshot());
  expect(takeUpdate('b', url, storage)).toBeUndefined();
  // Even a new checker in a stale document must not start a reload loop.
  await createUpdateChecker(options).check();
  await createUpdateChecker({...options, currentVersion:'b', fetchVersion:async () => 'a'}).check();
  expect(navigations).toEqual(['b']);
});

test('wrong build and normal visits discard the handoff', async () => {
  for (const search of ['?update=c', '']) {
    const {options, storage} = setup();
    await createUpdateChecker(options).check();
    expect(takeUpdate('b', new URL('https://localhost/'+search), storage)).toBeUndefined();
  }
});

test('a busy client defers before and after preparation and snapshots only when safe', async () => {
  const {options, navigations} = setup();
  let busy = true, count = 0;
  const checker = createUpdateChecker({...options, isBusy:() => busy, prepare:async () => {
    if (++count === 1) busy = true;
    return true;
  }});
  await checker.check();
  expect(count).toBe(0);
  busy = false;
  await checker.check();
  expect(navigations).toEqual([]);
  busy = false;
  await checker.check();
  expect(navigations).toEqual(['b']);
});

test('offline, malformed, current and incomplete builds keep the document, then recover', async () => {
  const {options, navigations} = setup();
  const versions = [null, {}, '', 'a', 'b', 'b'];
  let ready = false;
  const checker = createUpdateChecker({...options, prepare:() => ready, fetchVersion:async () => {
    const version = versions.shift();
    if (version === null) throw Error('offline');
    return version;
  }});
  while (versions.length > 1) await checker.check();
  expect(navigations).toEqual([]);
  ready = true;
  await checker.check();
  expect(navigations).toEqual(['b']);
});

test('stop, denied storage, quota and no controlling worker prevent navigation', async () => {
  const {options, navigations, storage} = setup();
  const stopped = createUpdateChecker({...options, prepare:async () => { stopped.stop(); return true; }});
  await stopped.check();
  const denied = () => { throw Error('denied'); };
  await createUpdateChecker({...options, storage:denied}).check();
  await createUpdateChecker({...options, storage:() => ({...storage(), setItem:denied})}).check();
  await createUpdateChecker({...options, prepare:prepareUpdate}).check();
  expect(takeUpdate('b', new URL('https://localhost/?update=b'), denied)).toBeUndefined();
  expect(navigations).toEqual([]);
});

test('slow navigation holds input and native shares until cancellation', async () => {
  const events = [];
  let reject;
  const committed = new Promise((_, cancel) => { reject = cancel; });
  const win = {navigation:{navigate:(_, options) => {
    events.push(options.history);
    return {committed};
  }}};
  switchDocument(win, new URL('https://localhost/'), value => events.push(value));
  expect(events).toEqual([true, 'replace']);
  reject(Error('aborted'));
  await Promise.resolve();
  expect(events).toEqual([true, 'replace', false]);
});

test('WebView cancels a stalled navigation before unlocking the old document', () => {
  const events = [];
  let expire;
  const win = {
    location:{replace:() => events.push('replace')},
    stop:() => events.push('stop'),
    setTimeout:fn => { expire = fn; },
    addEventListener:() => {},
  };
  switchDocument(win, new URL('https://localhost/'), value => events.push(value));
  expect(events).toEqual([true, 'replace']);
  expire();
  expect(events).toEqual([true, 'replace', 'stop', false]);
});
