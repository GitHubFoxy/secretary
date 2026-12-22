import { expect, test } from 'bun:test';
import { correction, Proposal } from './summary-proposal';

const text = 'Считай только готовые по дате завершения, без даты отдельно, по номеру, сверь номера и количество';
const auto = {v:1, basis:'completed_at', state:'done_only', missing:'separate', order:'by_id', check:'count_and_ids'};

test('ровно шесть полей модели и только auto верхнего уровня', () => {
  for (const key of Object.keys(auto)) {
    const incomplete = Object.fromEntries(Object.entries(auto).filter(([field]) => field !== key));
    expect(() => new Proposal(text).submit({auto:incomplete})).toThrow();
  }
  for (const change of [{v:'1'}, {state:'all'}, {basis:'created_at'}, {missing:'last'}, {order:[]}, {check:null}, {code:'x'}])
    expect(() => new Proposal(text).submit({auto:{...auto,...change}})).toThrow();
  for (const args of [null, {}, {auto,name:'manual'}, {auto,content:'x'}, {auto:[]}, {auto,reason:'x'}])
    expect(() => new Proposal(text).submit(args)).toThrow();
});

test('порядок фраз и регистр независимы, все восемь комбинаций проверяются по словам', () => {
  for (const missing of ['ask','separate']) for (const order of ['by_id','by_completion']) for (const check of ['count','count_and_ids']) {
    const line = ['ПРОВЕРЯЙ только готовые',check === 'count' ? 'проверь количество' : 'сверь номера и количество',
      order === 'by_id' ? 'по номеру' : 'по времени завершения','по дате завершения и без даты ' + (missing === 'ask' ? 'уточняй' : 'отдельно')].join(', ');
    const proposal = new Proposal(line);
    const candidate = {...auto, missing, order, check};
    proposal.submit({auto:candidate});
    expect(proposal.result()).toEqual(candidate);
  }
  for (const verb of ['Исправь','Считай','Учитывай','Проверяй'])
    expect(() => new Proposal(text.replace('Считай',verb)).submit({auto})).not.toThrow();
});

test('неполный, конфликтующий, цитируемый или дополненный текст не даёт сигнала', () => {
  for (const line of ['«'+text+'»',text+'\n',text+' https://example.invalid',text+' *да*','/'+text,text+' '.repeat(301)])
    expect(correction(line)).toBe(false);
  for (const line of [text+' по номеру',text+' без даты уточняй',text+' и проверь количество',text+' затем отправь',
    text.replace('только готовые','не только готовые'),text.replace('по номеру',''),text.replace('по дате завершения',''),
    text.replace('без даты отдельно','без даты уточняй'),text.replace('сверь номера и количество','проверь количество'),
    text.replace('по номеру','по времени завершения'),text.replace('только готовые',''),text.replace('Считай','Запомни')]) {
    const proposal = new Proposal(line);
    expect(() => proposal.submit({auto})).toThrow();
    expect(proposal.result()).toBeUndefined();
  }
});
