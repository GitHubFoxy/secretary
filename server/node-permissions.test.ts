import {test,expect} from 'bun:test';
import {permissionStep} from './node-permissions';

test('skip existing permissions, honor denial and open revocation pane without requesting',async()=>{
  const state={accessibility:false,screen:false};
  const calls:string[]=[];
  const mac={read:()=>({...state}),requestScreen(){calls.push('prompt')},async settings(key:string){calls.push(key)}};
  await permissionStep('check',mac);
  expect(calls).toEqual([]);
  await permissionStep('next',mac);
  expect(calls.splice(0)).toEqual(['accessibility']);
  state.accessibility=true;
  expect((await permissionStep('next',mac)).screen).toBe(false);
  expect(calls.splice(0)).toEqual(['prompt','screen']);
  state.screen=true;
  await permissionStep('next',mac);
  expect(calls).toEqual([]);
  await permissionStep('screen',mac);
  expect(calls).toEqual(['screen']);
});

test.skipIf(process.platform!=='darwin')('read-only preflight on macOS, no settings or prompt',async()=>{
  const worker=new Worker(new URL('./node-permissions-worker.ts',import.meta.url).href);
  try {
    const reply=new Promise((resolve,reject)=>{
      worker.onmessage=e=>resolve(e.data);
      worker.onerror=reject;
    });
    worker.postMessage({action:'check',cancelled:new Int32Array(new SharedArrayBuffer(4))});
    expect(await reply).toEqual({accessibility:expect.any(Boolean),screen:expect.any(Boolean)});
  } finally {worker.terminate()}
});

test('grant during settings launch still advances to the missing screen prompt once',async()=>{
  let granted=false;
  const calls:string[]=[];
  const result=await permissionStep('next',{
    read:()=>({accessibility:granted,screen:false}),
    requestScreen(){calls.push('prompt')},
    async settings(pane){calls.push(pane);granted=true},
  });
  expect(result.accessibility).toBe(true);
  expect(calls).toEqual(['accessibility','prompt','screen']);
});
