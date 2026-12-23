import { expect,test } from 'bun:test';
import { openDatabase } from './database';
import { geoRequest, geoResponse } from './geo';

const host = 'test-host';
const ask = 'Когда приду домой, напомни купить продукты';
function setup() {
  const db = openDatabase(':memory:');
  const deviceId = crypto.randomUUID();
  const post = async (data:object,identity='phone',target=host) => {
    const response = await geoResponse(db,host,identity,new Request('https://example.org/api/geo',{
      method:'POST',headers:{'X-Secretary-Host':target,'Content-Type':'application/json'},body:JSON.stringify(data),
    }));
    if (!response.ok) return response.status;
    return response.json();
  };
  const sync = (events:object[]=[],identity='phone',id=deviceId) =>
    post({op:'sync',version:1,name:'Pixel',deviceId:id,events},identity);
  return {db,deviceId,post,sync};
}

test('#204 один телефон получает черновик, только его ACK подтверждает регистрацию',async () => {
  const {db,sync,deviceId} = setup();
  geoRequest(db,'1',ask);
  const [rule] = (await sync()).reminders;
  expect(rule).toMatchObject({deviceId,desired:'active',observed:'pending',text:'Купить продукты'});
  const ack = {eventId:'a',id:rule.id,rev:rule.rev,kind:'registered',seq:1,placeVersion:1};
  expect(await sync([ack],'other')).toBe(409);
  expect(await sync([ack],'other',crypto.randomUUID())).toBe(409);
  for (let i=0;i<2;i++) {
    const snapshot = await sync([ack]);
    expect(snapshot.acked).toEqual(['a']);
    expect(snapshot.reminders[0]).toMatchObject({observed:'registered',placeVersion:1});
  }
});
