import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { matches, type Model, type Route, type Subscriptions } from './subscriptions';
import { lifetime, launchFailure } from './retry';

type Pair = Pick<Model,'harness'|'model'> & {sourceId:string;routes:Route[]};
type Settings = {
  mode: 'ask'|'wait'|'auto'; candidateId: string|null; reserve: 5|10|20|null;
  allowContext: boolean; equivalent: boolean;
};
type Candidate = Pick<Route,'id'|'harness'|'model'|'subscription'|'reasoning'> & {
  maxReserve?: number; label: string; available: boolean; reason: string|null;
};
type Offer = {
  queueId: number; version: number; state:'ask'|'waiting'|'switching'|'blocked';
  candidate: Candidate|null; reason:string; retryAt:number|null; expiresAt:number;
  reserve: Settings['reserve']; canContinue:boolean;
};
type Pending = { offer: Offer; source:string; decision?:'continue'|'wait' };
const initial: Settings = {mode:'ask',candidateId:null,reserve:null,allowContext:false,equivalent:false};

export class SwitchPolicy {
  private active = new Set<string>();
  constructor(private db: Database, private provider: Subscriptions, private publish:()=>void) {}

  changed() { this.publish(); }

  defer(route:Route, error:unknown) {
    const {retryAt} = launchFailure(error);
    if (!retryAt || retryAt <= Date.now()) return;
    this.db.run(`INSERT INTO subscription_wait(scope,retry_at) VALUES(?,?)
      ON CONFLICT(scope) DO UPDATE SET retry_at=max(retry_at,excluded.retry_at)`,[route.id,retryAt]);
  }

  private cooldown(route:Route) {
    const row = this.db.query('SELECT retry_at FROM subscription_wait WHERE scope=? AND retry_at>?')
      .get(route.id,Date.now()) as {retry_at:number}|null;
    return row?.retry_at;
  }

  private async quota(route:Route) {
    try { return await this.provider.quota(route); }
    catch (error) {
      this.defer(route,error);
      throw error;
    }
  }
  returnToPrimary(id:number, queueId:number) {
    const p = this.pending(id);
    if (!p || p.offer.state !== 'switching' || p.offer.queueId !== queueId) return false;
    p.offer.state = 'waiting';
    p.offer.reason = 'Проверяем восстановившуюся основную подписку';
    p.decision = 'wait';
    this.store(id,p);
    return true;
  }

  block(id:number) {
    const p = this.pending(id);
    if (!p) return;
    p.offer.state = 'blocked';
    p.offer.reason = 'Замещение не удалось. Проверьте поручение';
    this.store(id,p);
  }

  async verify(id:number,route:Route,substitute:boolean) {
    const { left } = await this.quota(route);
    const pending = this.pending(id);
    const offer = pending?.offer;
    if (substitute && (offer?.state !== 'switching' || offer.candidate?.id !== route.id || !offer.reserve))
      throw Error('Разрешение на замещение устарело');
    if (substitute) {
      const source = this.provider.routes.find(r => r.id === pending?.source);
      if (!source || this.cooldown(source)) throw Error('Не удалось проверить основной маршрут');
      const current = await this.quota(source);
      if (current.left > 0) return false;
      if (current.left !== 0) throw Error('Исчерпание основной подписки не подтверждено');
    }
    const floor = substitute ? offer!.reserve! + route.maxDebit : route.maxDebit;
    if (this.cooldown(route) || !Number.isFinite(left) || left < floor)
      throw Error('Остаток подписки не подтверждён');
    return true;
  }

  source(model: Model) {
    return this.provider.routes.find(route => matches(route,model));
  }

  // The full OpenCode model ID includes the provider prefix. Pin consent to
  // the exact configured routes too, so changing accounts requires a new rule.
  private pair({harness,model}:Pick<Model,'harness'|'model'>) {
    const routes = this.provider.routes.filter(r => r.harness === harness && r.model === model);
    const sourceId = createHash('sha256').update(JSON.stringify([harness,model,routes.map(r=>r.id).sort()])).digest('hex');
    return {harness,model,sourceId,routes};
  }

  sources(models: Model[]) {
    const unique = new Map<string,Pair>();
    for (const model of [...this.provider.routes,...models]) {
      const key = JSON.stringify([model.harness,model.model]);
      if (!unique.has(key)) unique.set(key,this.pair(model));
    }
    return [...unique.values()];
  }

  private settings(pair:Pair):Settings {
    const row = this.db.query('SELECT source,settings FROM switch_rules WHERE harness=? AND model=?')
      .get(pair.harness,pair.model) as {source:string;settings:string}|null;
    if (!row || row.source !== pair.sourceId) return initial;
    const value = JSON.parse(row.settings);
    if (value.candidateId && !this.alternatives(pair.routes[0]).some(route => route.id === value.candidateId)) return initial;
    return value;
  }

  private alternatives(source?:Route) {
    return this.provider.routes.filter(route => source && route.harness !== source.harness && route.account !== source.account);
  }

  private async candidate(route:Route, reserve:Settings['reserve']):Promise<Candidate> {
    const {id,harness,model,subscription,reasoning} = route;
    const label = model + ' · ' + reasoning;
    let reason:string|null = null;
    let maxReserve: number|undefined;
    let discovered = false;
    try {
      const models = await this.provider.catalog(harness,true);
      discovered = true;
      if (!models.length) reason = 'В каталоге Host нет доступных моделей';
      else if (!models.some(m => m.id === model && m.supportedReasoningEfforts.some(e => e.reasoningEffort === reasoning)))
        reason = 'Модель или reasoning отсутствуют в каталоге';
      else if (this.cooldown(route)) reason = 'Провайдер попросил подождать';
      else if (this.active.has(route.account)) reason = 'Подписка занята';
      else {
        const {left} = await this.quota(route);
        if (Number.isFinite(left)) maxReserve = left - route.maxDebit;
        if (maxReserve === undefined || maxReserve < (reserve ?? 0)) reason = 'Недостаточно остатка с учётом резерва';
      }
    } catch {
      reason = discovered ? 'Не удалось подтвердить доступность подписки' : 'Не удалось загрузить каталог моделей';
    }
    return {id,harness,model,subscription,reasoning,label,maxReserve,available:!reason,reason};
  }

  private revision(pair:Pair) {
    return this.db.query<{revision:number},[string,string]>('SELECT revision FROM switch_rules WHERE harness=? AND model=?')
      .get(pair.harness,pair.model)?.revision ?? 0;
  }

  requiresRoute(model:Model) {
    const pair = this.pair(model);
    return pair.routes.length > 0 && this.revision(pair) > 0;
  }

  async view(pair:Pair) {
    const {sourceId,routes} = pair;
    const source = routes[0];
    const candidates:Candidate[] = [];
    const settings = this.settings(pair);
    for (const route of this.alternatives(source)) candidates.push(await this.candidate(route,settings.reserve));
    return {sourceId,revision:this.revision(pair),settings:this.settings(pair),candidates};
  }

  save(pair:Pair, value:Settings, revision:unknown) {
    const {sourceId,harness,model,routes} = pair;
    const source = routes[0];
    if (routes.some(r => r.account !== source.account || r.limitId !== source.limitId))
      throw Error('Для этой модели настроены разные подписки');
    if (!value || !['ask','auto','wait'].includes(value.mode) || ![null,5,10,20].includes(value.reserve) ||
        typeof value.allowContext !== 'boolean' || typeof value.equivalent !== 'boolean' ||
        (value.candidateId !== null && !this.alternatives(source).some(r => r.id === value.candidateId)))
      throw Error('Неверные настройки замещения');
    const {mode,candidateId,reserve,allowContext,equivalent} = value;
    this.db.transaction(() => {
      if (revision !== this.revision(pair)) throw Error('Правило уже изменилось. Откройте настройки заново');
      const rows = this.db.query('SELECT session,data FROM switch_pending').all() as {session:number;data:string}[];
      for (const row of rows) {
        const pending:Pending = JSON.parse(row.data);
        if (!routes.some(r => r.id === pending.source)) continue;
        if (pending.offer.state === 'switching') throw Error('Разовый запуск уже начался');
        if (pending.offer.state === 'blocked') continue;
        pending.offer.canContinue = false;
        pending.offer.state = 'waiting';
        pending.offer.candidate = null;
        if (pending.decision !== 'wait') pending.decision = undefined;
        this.store(row.session,pending,false);
      }
      this.db.run('INSERT OR REPLACE INTO switch_rules(harness,model,source,settings,revision) VALUES(?,?,?,?,?)',
        [harness,model,sourceId,JSON.stringify({mode,candidateId,reserve,allowContext,equivalent}),Number(revision)+1]);
    })();
    this.publish();
  }

  pending(id:number):Pending|undefined {
    const row = this.db.query('SELECT data FROM switch_pending WHERE session=?').get(id) as any;
    return row && JSON.parse(row.data);
  }

  private store(id:number, pending:Pending, notify=true) {
    pending.offer.version++;
    this.db.run('INSERT OR REPLACE INTO switch_pending(session,queue_id,data) VALUES(?,?,?)',
      [id,pending.offer.queueId,JSON.stringify(pending)]);
    if (notify) this.publish();
  }

  decide(cmd:any) {
    const {id,queueId,version,decision,clientMessageId:key} = cmd;
    if (!Number.isSafeInteger(queueId) || !Number.isSafeInteger(version) || !['continue','wait'].includes(decision) ||
        typeof key !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(key))
      throw Error('Неверные параметры решения');
    const intent = JSON.stringify([id,queueId,version,decision]);
    const prior = this.db.query('SELECT intent FROM switch_decisions WHERE uuid=?').get(key) as any;
    if (prior) {
      if (prior.intent !== intent) throw Error('UUID уже использован для другого решения');
      return false;
    }
    const p = this.pending(id);
    if (!p || p.offer.queueId !== queueId || p.offer.version !== version || p.offer.state !== 'ask' ||
        p.offer.expiresAt <= Date.now() || (decision === 'continue' && !p.offer.canContinue))
      throw Error('Предложение устарело');
    p.decision = decision;
    p.offer.state = 'waiting';
    p.offer.canContinue = false;
    this.db.transaction(() => {
      this.db.run('INSERT INTO switch_decisions VALUES(?,?)',[key,intent]);
      this.store(id,p,false);
    })();
    this.publish();
    return true;
  }

  async check(id:number, queueId:number, source:Route|undefined, eligible:boolean, valid:()=>boolean, expires?:number) {
    const prior = this.pending(id);
    const pair = source && this.pair(source);
    const settings = pair ? this.settings(pair) : initial;
    const offer:Offer = {queueId,version:prior?.offer.version ?? 0,state:'waiting',candidate:null,
      reason:'',retryAt:null,expiresAt:prior?.offer.expiresAt ?? expires ?? Date.now()+lifetime,
      reserve:settings.reserve,canContinue:false};
    const p:Pending = {offer,source:prior?.source ?? source?.id ?? '',decision:prior?.decision};
    const current = () => valid() && this.pending(id)?.offer.version === prior?.offer.version &&
      JSON.stringify(pair ? this.settings(pair) : initial) === JSON.stringify(settings);
    function wait(reason:string, state:Offer['state']='waiting', at=Date.now()+60_000) {
      offer.state = state;
      if (state !== 'ask') offer.canContinue=false;
      offer.reason = reason;
      return {wait:Math.min(offer.expiresAt,at) - Date.now()};
    }
    const choose = async () => {
      if (!source) return wait('Не подтверждён маршрут модели и reasoning','blocked');
      if (p.source !== source.id) return wait('Маршрут изменился','blocked');
      if (Date.now() >= offer.expiresAt) return wait('Срок ожидания истёк','blocked');
      if (prior?.offer.state === 'switching' || prior?.offer.state === 'blocked')
        return wait('Нужна проверка поручения','blocked');
      const until = this.cooldown(source);
      if (until) {
        offer.retryAt = until;
        return wait('Провайдер попросил подождать','waiting',until);
      }
      if (this.active.has(source.account)) return wait('Подписка занята','waiting',Date.now()+2000);
      const quota = await this.quota(source);
      if (quota.left >= source.maxDebit) return {route:source};
      if (quota.left > 0) return wait('Остатка может не хватить для безопасного запуска');
      if (quota.left !== 0) return wait('Остаток не подтверждён');
      offer.retryAt = quota.retryAt ?? null;
      const at = quota.checkAt ?? Date.now()+60_000;
      const route = this.alternatives(source).find(r=>r.id===settings.candidateId);
      if (!eligible || !route || settings.mode === 'wait' || p.decision === 'wait')
        return wait('Исчерпан лимит основной подписки','waiting',at);
      if (!settings.allowContext || !settings.equivalent || settings.reserve === null)
        return wait('Выберите резерв и подтвердите оба разрешения','waiting',at);
      const candidate = offer.candidate = await this.candidate(route,settings.reserve);
      if (!candidate.available) return wait(candidate.reason!,'waiting',Math.min(at,Date.now()+60_000));
      if (settings.mode === 'ask' && p.decision !== 'continue') {
        offer.canContinue = true;
        return wait('Исчерпан лимит основной подписки','ask',at);
      }
      return {route};
    };
    let choice = await choose().catch(()=>wait('Не удалось проверить подписку'));
    if (!current()) return;
    if (Date.now() >= offer.expiresAt) choice = wait('Срок ожидания истёк','blocked');
    if ('route' in choice && (this.active.has(choice.route.account) || this.cooldown(choice.route))) choice = wait('Подписка занята','waiting',Date.now()+2000);
    if ('wait' in choice) {
      this.store(id,p);
      return {delay:offer.state === 'blocked' ? 0 : Math.max(1000,choice.wait)+Math.floor(Math.random()*250)};
    }
    const route = choice.route;
    const substitute = route !== source;
    if (substitute) {
      offer.state='switching';
      offer.reason='Разовое замещение';
      this.store(id,p);
    } else if (prior) {
      this.db.run('DELETE FROM switch_pending WHERE session=?',[id]);
      this.publish();
    }
    this.active.add(route.account);
    return {route,substitute,expiresAt:offer.expiresAt,release:()=>this.active.delete(route.account)};
  }
}
