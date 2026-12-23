import {test, expect} from 'bun:test';
import {JSDOM} from 'jsdom';
import {paint, submitAnswer} from './visual.js';

test('untrusted tree cannot introduce executable tags, links, event handlers or file inputs',()=>{
  const {document} = new JSDOM('').window;
  const attrs = [['onload','bad()'],['src','/private'],['type','file'],['href','/private'],['name','parent']];
  paint(document,['script','iframe','a','object','base','meta','img','form','input','svg','rect'].map((tag,i)=>[tag,i,attrs,[]]));
  expect(document.querySelectorAll('script,iframe,a,object,base,meta,img,form,[href],[src],[name],[onload]').length).toBe(0);
  expect(document.querySelector('input').type).toBe('text');
  expect(document.querySelector('rect').namespaceURI).toBe('http://www.w3.org/2000/svg');
  paint(document,[['span',3,[],['<script>alert(1)</script>']]]);
  expect(document.querySelector('script')).toBeNull();
  expect(document.body.textContent).toContain('<script>');
});

test('same control survives updates and keeps current typing',()=>{
  const {document}=new JSDOM('').window;
  const tree=[['input',1,[],[]],['b',2,[],['1']]];
  paint(document,tree);
  const control=document.querySelector('input');
  control.focus();
  control.value='новый ввод';
  tree[1][3]=['2'];
  paint(document,tree);
  expect(document.activeElement).toBe(control);
  expect(control.value).toBe('новый ввод');
  expect(document.querySelector('b').textContent).toBe('2');
});

test('retry across reconnect keeps UUID only for the same unconfirmed intent',async()=>{
  const storage=new JSDOM('',{url:'https://test.invalid'}).window.sessionStorage;
  const ids=[];
  const run=(host,id,cursor,text,ack)=>submitAnswer(host,id,cursor,text,key=>{ids.push(key);return ack;},storage);
  await expect(run('a',1,4,'yes',false)).rejects.toThrow();
  for(const args of [['b',1,4,'yes'],['a',2,4,'yes'],['a',1,5,'yes'],['a',1,4,'no'],['a',1,4,'yes'],['a',1,4,'yes']])
    await run(...args,true);
  expect(ids[5]).toBe(ids[0]);
  expect(new Set(ids).size).toBe(6);
  expect(storage.length).toBe(0);
});
