import {expect, test} from 'bun:test';
import {sessionEdits, previewSessions, applySessionDelta} from './session-edits.js';

function setup() {
  const requests = [], errors = [];
  let edits, refreshes = 0;
  const state = sessionEdits({
    change: next => edits = next, failed: e => errors.push(e),
    refresh: () => refreshes++,
    request() {
      const pending = Promise.withResolvers();
      requests.push(pending);
      return pending.promise;
    },
  });
  return {state, requests, errors, render: s => previewSessions([s], edits)[0], refreshed: () => refreshes};
}
const hide = {type:'visibility', id:2, hidden:true};

test('rollback removes only the local patch and keeps concurrent metadata', async () => {
  const {state, requests, errors, render} = setup();
  const original = {id:2, hidden:false};
  const action = state.submit(hide);
  expect(render(original)).toEqual({id:2, hidden:true, saving:true});
  expect(original.hidden).toBe(false);
  await state.submit(hide);
  expect(requests).toHaveLength(1);
  const remote = {...original, name:'Новое имя'};
  expect(render(remote).name).toBe(remote.name);
  requests[0].reject(new Error('Отказ'));
  await action;
  expect(errors).toHaveLength(1);
  expect(render(remote)).toBe(remote);
});

test('old ACK cannot remove a new edit after reconnect, timeout requests a snapshot only', async () => {
  const {state, requests, render, refreshed} = setup();
  const old = state.submit(hide);
  state.clear();
  const next = state.submit({type:'rename', id:2, name:'Чат'});
  requests[0].resolve();
  await old;
  expect(render({id:2}).name).toBe('Чат');
  requests[1].reject({uncertain:true});
  await next;
  expect(render({id:2}).saving).toBeUndefined();
  expect(refreshed()).toBe(1);
  expect(requests).toHaveLength(2);
});

test('a missing revision or an unknown session needs a fresh snapshot', () => {
  const rows = [{id:2}, {id:3}];
  const changed = [{id:2,hidden:true}];
  expect(applySessionDelta(rows,1,{revision:2,changed})).toEqual([...changed,rows[1]]);
  expect(applySessionDelta(rows,1,{revision:3,changed})).toBeNull();
  expect(applySessionDelta(rows,1,{revision:2,changed:[{id:7}]})).toBeNull();
});

test('confirmed visibility releases a lost ACK without undoing a later edit', async () => {
  const {state, requests, errors, render} = setup();
  const original = {id:2, hidden:true};
  const action = state.submit(hide);
  state.observe([original]);
  expect(render(original)).toBe(original);
  const restore = state.submit({...hide, hidden:false});
  requests[0].reject({uncertain:true});
  await action;
  expect(render(original)).toMatchObject({saving:true,hidden:false});
  expect(errors).toHaveLength(0);
  requests[1].resolve({});
  await restore;
});
