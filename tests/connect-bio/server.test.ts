import {test, expect} from 'bun:test';
import {generateKeyPairSync,sign} from 'node:crypto';
import {payload,TestApprovals} from './server';
const pair = (namedCurve='prime256v1')=>generateKeyPairSync('ec',{namedCurve});
const phone = pair();
function proof(r: ReturnType<TestApprovals['issue']>, key=phone) {
  return {challenge:r.challenge, publicKey:key.publicKey.export({format:'der',type:'spki'}).toString('base64url'),
    signature:sign('sha256',payload(r),key.privateKey).toString('base64url')};
}
test('привязка, вход, повтор и подмена ключа',()=>{
  const s=new TestApprovals();
  const bind=proof(s.issue());
  expect(s.consume(bind)).toBe('bound');
  expect(s.consume(bind)).toBe('stale');
  expect(s.consume(proof(s.issue(),pair()))).toBe('invalid');
  const login=proof(s.issue());
  expect(s.consume(login)).toBe('approved');
  expect(s.consume(login)).toBe('stale');
});
test('домен, действие, устройство, срок и случайный вызов входят в подпись',()=>{
  const s=new TestApprovals();
  for(const field of [{origin:'https://other.invalid'},{action:'login' as const},{device:'Other'},{expiresAt:1},{challenge:'x'}]){
    const r=s.issue();
    expect(s.consume({...proof({...r,...field}),challenge:r.challenge})).toBe('invalid');
    expect(s.consume(proof(r))).toBe('stale');
  }
});
test('отмена, устаревание, истечение, неподходящая кривая',()=>{
  const s=new TestApprovals();
  const old=proof(s.issue()),r=s.issue();
  expect(s.consume(old)).toBe('stale');
  expect(s.consume({challenge:r.challenge})).toBe('cancelled');
  expect(s.consume(proof(r))).toBe('stale');
  const late=s.issue();
  expect(s.consume(proof(late),late.expiresAt)).toBe('expired');
  expect(s.consume(proof(s.issue(),pair('secp384r1')))).toBe('invalid');
});
