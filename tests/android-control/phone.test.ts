import {test, expect} from 'bun:test';
import {phone} from './phone';

test('стенд не ищет пакеты и не продолжает после неопределённого действия',async () => {
  const commands:string[] = [];
  let capability = {protocol:3,registration:'selected',installed:['sample.catalog'],allApps:false};
  const call = async ({action,target}:Record<string,string>) => {
    commands.push(action);
    if (action === 'capabilities') return capability;
    expect(target).toBe('sample.help');
    return {screen:'s',status:action === 'click' ? 'unverified' : 'verified'};
  };
  const request = 'Открой справку на телефоне';
  expect(await phone(request,call)).toContain('Нет доступа');
  expect(commands).toEqual(['capabilities']);
  capability = {protocol:4,registration:'all',installed:[],allApps:true};
  expect(await phone(request,call)).toContain('не подтверждён');
  expect(commands).toEqual(['capabilities','capabilities','open','inspect','click']);
});
