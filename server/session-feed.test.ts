import {expect, test} from 'bun:test';
import {sessionFeed} from './session-feed';

test('changes require opt-in and a stable ordered set on the same socket', () => {
  const feed = sessionFeed();
  const a:object[] = [], b:object[] = [];
  const first = (event:object) => a.push(event);
  const legacy = (event:object) => b.push(event);
  const rows = [{id:1, name:'unchanged'}, {id:2, name:'old'}];
  feed.full(first, rows);
  feed.full(legacy, rows);
  feed.enable(first);
  feed.publish(rows);
  expect(a).toHaveLength(1);
  const updated = [rows[0], {id:2, name:'new'}];
  feed.publish(updated);
  expect(a.at(-1)).toEqual({type:'sessionDelta',revision:2,changed:[updated[1]]});
  expect(b.at(-1)).toMatchObject({type:'sessions',sessions:updated});
  feed.publish([...updated].reverse());
  expect(a.at(-1)).toMatchObject({type:'sessions',revision:3});
  feed.publish([updated[1]]);
  expect(a.at(-1)).toMatchObject({type:'sessions',revision:4});
  feed.close(first);
  feed.publish(rows);
  expect(a).toHaveLength(4);
});

test('only the author of an edit gets its commit ID, even for an idempotent edit', () => {
  const feed = sessionFeed();
  const a:object[] = [], b:object[] = [];
  const send = (event:object) => a.push(event);
  const peer = (event:object) => b.push(event);
  const rows = [{id:1}, {id:2}];
  for (const client of [send,peer]) {
    feed.full(client,rows);
    feed.enable(client);
  }
  const changed = [{id:1},{id:2,hidden:true}];
  feed.publish(changed,{send,requestId:'a'});
  expect(a.at(-1)).toMatchObject({committed:'a'});
  expect(JSON.stringify(b)).not.toContain('committed');
  feed.publish(changed,{send,requestId:'b'});
  expect(a.at(-1)).toMatchObject({committed:'b', changed:[]});
  expect(b).toHaveLength(2);
});
