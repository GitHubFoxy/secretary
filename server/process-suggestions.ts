import {hash, normalized, safe} from './procedure-review';
import {SECRETARY_ID} from './session-id';
import type {Skills} from './skills';
import {taskOutcome} from './task-outcome';
import {salutation} from './voice-command';
import {sensitive} from './voice-context';

// Only the fixed descriptions and procedures below can become instructions.
// A conversation supplies evidence for a procedure, never executable steps.
const processes = [
  {
    name:'compare-price-deadline',
    description:'Сравнить предложения по цене и срокам',
    request:/^(?:сравни|сопоставь) (?:два |три |эти )?(?:вариант[аы]|предложения|тариф[аы]) по (?:цене|стоимости) и срокам(?: (?:поставки|доставки|выполнения))?(?: для (?:первого |второго |нового |текущего |следующего )?проекта)?$/u,
    result:/^(?:сравнил|сопоставил)[аи]?(?: (?:варианты|предложения|тарифы))? по (?:цене|стоимости) и срокам(?: поставки| доставки| выполнения)?$/u,
    steps:'Сопоставь цены за одинаковый объём. Для каждого варианта укажи стоимость и срок. Отметь пропуски и проверь, что у всех вариантов совпадают единицы сравнения.',
  },
  {
    name:'meeting-decisions-actions',
    description:'Выделить решения и задачи из итогов встречи',
    request:/^(?:(?:подведи|разбери|собери|подготовь) итоги (?:встречи|совещания|созвона)|разбери (?:запись|заметки|протокол) (?:встречи|совещания|созвона)),? (?:(?:и|затем|потом) )?(?:выдели|выпиши|перечисли) решения и (?:задачи|следующие шаги|поручения)$/u,
    result:/^(?:(?:выделил|выписал|перечислил)[аи]? решения и (?:задачи|следующие шаги|поручения)|решения и задачи выделены)$/u,
    steps:'Отдели принятые решения от обсуждавшихся вариантов. Перечисли следующие действия. Укажи ответственных и сроки только там, где они названы явно. Проверь каждую задачу по исходным заметкам.',
  },
  {
    name:'reconcile-lists',
    description:'Сверить два списка и выделить расхождения',
    request:/^(?:сверь|сравни|сопоставь) (?:два списка|списки)(?: (?:товаров|заказов|задач|позиций))?,? (?:(?:и|затем|потом) )?(?:покажи|найди|выдели|выпиши) (?:различия|расхождения|отличия)$/u,
    result:/^(?:(?:списки )?(?:сверил[аи]?|сравнил[аи]?|сопоставил[аи]?)(?: списки)?,? (?:(?:и|затем|потом) )?(?:(?:показал|выделил|выписал)[аи]?|нашел|нашл[аи]) (?:\d{1,3} )?(?:различи[яй]|расхождени[яй]|отличи[яй])|списки сверены, расхождения (?:выделены|найдены))$/u,
    steps:'Определи общий признак для сопоставления позиций. Покажи, что встречается только в первом или только во втором списке. Проверь повторы и отдельно укажи неоднозначные совпадения.',
  },
  {
    name:'expense-category-totals',
    description:'Сгруппировать расходы по категориям и проверить итог',
    request:/^(?:сгруппируй|разбей|распредели) (?:расходы|траты)(?: за (?:день|неделю|месяц))? по категориям,? (?:(?:и|затем|потом) )?(?:посчитай|подсчитай|покажи) (?:суммы|итоги|общую сумму|итог)$/u,
    result:/^(?:сгруппировал|разбил|распределил)[аи]? (?:расходы|траты)(?: по категориям)?,? (?:(?:и|затем|потом) )?(?:посчитал|подсчитал|показал)[аи]? (?:суммы|итоги|общую сумму|итог)(?:\. итого[ :] ?\d{1,3} (?:рублей|рубля|рубль))?$/u,
    steps:'Разнеси каждую трату в одну категорию. Для неоднозначных записей выдели отдельную группу. Подсчитай суммы по категориям и сверь общий итог с исходными расходами. Не складывай разные валюты.',
  },
];

type Evidence = {source:string; fingerprint:string};
type Store = {
  epoch:number;
  peers:WeakMap<object,Map<string,Evidence>>;
  offered:Set<string>;
  receipts:Set<string>;
};

function evidence(text:string,answer:string) {
  if (!safe(text,400) || !safe(answer,1800) || sensitive(text) || sensitive(answer) ||
      taskOutcome(answer) !== 'reported' || /[\r\n]/u.test(text)) return;
  const request = normalized(text).replace(salutation,'').replace(/[.!]$/u,'');
  const result = normalized(answer).replaceAll('ё','е').replace(/^готово[.!] /u,'').replace(/[.!]$/u,'');
  const process = processes.find(p=>p.request.test(request) && p.result.test(result));
  if (process) return {process,fingerprint:hash([request,result])};
}

export class ProcessSuggestions {
  constructor(private offered:(name:string)=>boolean=()=>false,
              private markOffered:(name:string)=>void=()=>{}) {}
  private readonly stores = new WeakMap<Skills,Store>();

  observe(peer:object,epoch:number,requestId:string,text:string,answer:string,skills:Skills) {
    if (!peer || !Number.isSafeInteger(epoch) || epoch<0 || !requestId) return;
    let store = this.stores.get(skills);
    if (!store) {
      store = {epoch,peers:new WeakMap(),offered:new Set(),receipts:new Set()};
      this.stores.set(skills,store);
    }
    if (epoch<store.epoch) return;
    if (epoch>store.epoch) {
      store.epoch = epoch;
      store.peers = new WeakMap();
    }

    const example = evidence(text,answer);
    if (!example || store.offered.has(example.process.name)) return;
    const {process:{name,description,steps},fingerprint} = example;
    const source = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId)
      ? requestId : hash(requestId);
    // Evidence stays on one socket. A receipt replayed on another socket
    // must not count there, even after the original socket was collected.
    if (store.receipts.has(source)) return;
    store.receipts.add(source);
    let seen = store.peers.get(peer);
    if (!seen) store.peers.set(peer,seen=new Map());
    const first = seen.get(name);
    if (!first) {
      seen.set(name,{source,fingerprint});
      return;
    }
    if (first.fingerprint === fingerprint) return;

    // Skills writes before emitting. Even if delivery fails, a second attempt
    // could create another proposal or override the owner's decision to decline.
    store.offered.add(name);
    seen.delete(name);
    try {
      if (skills.read(name) !== null || this.offered(name) || skills.hasProposal(name)) return;
      const content = `---\nname: ${name}\ndescription: ${description}\n---\n\n${steps}\n`;
      const reason = `В двух ответах отмечено выполнение одной процедуры. Источники в основном чате — ${first.source} и ${source}.`;
      skills.propose(SECRETARY_ID,name,content,reason);
      this.markOffered(name);
    } catch {
      console.warn('Не удалось предложить навык по повторным просьбам');
    }
  }
}
