import {inspectionReason} from './android-command.js';

export const demoTarget = 'rostics_demo';
export const controlActions = ['open','inspect','click','input','scroll_up','scroll_down','back'];
const elementId = /^[a-z][a-z0-9_]{0,39}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const search = /^(?=.*\p{L})[\p{L} ]{1,40}$/u;

type Element = {id:string; label:string; actions:string[]};
type Screen = {screen:string; elements:Element[]};

// Only Android can establish that a label comes from a public control or catalog.
function publicFormat(label:string) {
  return /^[\p{L}0-9 ·.,:!?'’"«»()%+&₽№×/–—-]+$/u.test(label) &&
    !/(?:[0-9][ .()-]*){6}|\/\//u.test(label) &&
    !/парол|оплат|плат[её]ж|разрешить|оформить заказ|код подтверждения|password|checkout|permission|\b(?:pay|otp|pin|cvv)\b/iu.test(label);
}

function validActions({id,label,actions}:Element, v3:boolean) {
  if (v3 && id === 'back') return label === 'Назад' && actions.every(a => a === 'back');
  if (v3 && id === 'list') return label === 'Список' && actions.every(a => a === 'scroll_down' || a === 'scroll_up');
  return actions.every(a => a === 'click' || a === 'input');
}

function validElement(value:any, v3:boolean): value is Element {
  return value && typeof value.id === 'string' && elementId.test(value.id) &&
    typeof value.label === 'string' && value.label.length <= 120 && !!value.label.trim() &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value.label) && Object.keys(value).length === 3 &&
    Array.isArray(value.actions) && value.actions.length <= 2 &&
    validActions(value,v3) &&
    new Set(value.actions).size === value.actions.length;
}

export class AndroidControl {
  private snapshot?: Screen & {target:string};
  private seen = new Set<string>();
  private owner?: AbortSignal;
  private uncertain = false;

  claim(turn:AbortSignal, revoke:()=>void) {
    if (this.owner || turn.aborted) return;
    this.owner = turn;
    turn.addEventListener('abort',revoke,{once:true});
    return () => turn.removeEventListener('abort',revoke);
  }

  available(turn?:AbortSignal) {
    if (!turn || turn.aborted || this.uncertain) return false;
    return this.owner === turn;
  }

  invalidate() { this.snapshot = undefined; }

  prepare(args:any, turn:AbortSignal) {
    const {action,target,screen,element,text} = args;
    const mutation = action !== 'inspect' && action !== 'open';
    const targeted = action === 'click' || action === 'input';
    const fields = ['action','target','registration'];
    if (mutation) fields.push('screen');
    if (targeted) fields.push('element');
    if (action === 'input') fields.push('text');
    if (!controlActions.includes(action) || !this.available(turn) ||
        Object.keys(args).length !== fields.length || !fields.every(k => Object.hasOwn(args,k)) ||
        (mutation && (!this.snapshot || this.snapshot.target !== target || this.snapshot.screen !== screen)) ||
        (targeted && !this.snapshot?.elements.some(e => e.id === element && e.actions.includes(action))) ||
        (action === 'input' && (typeof text !== 'string' || !search.test(text))))
      throw Error('Недопустимые параметры Android или устаревший экран');
    if (target !== demoTarget && mutation && !targeted) {
      const nav = this.snapshot?.elements.find(e => e.id === (action === 'back' ? 'back' : 'list'));
      // PublicWindow can leave navigation actions implicit and check them locally.
      if (!nav || (nav.actions.length && !nav.actions.includes(action))) throw Error('Навигация недоступна');
    }
    return {...(mutation && {screen}), ...(targeted && {element}), ...(action === 'input' && {text})};
  }

  finish(target:string, action:string, status:string, data:any, turn?:AbortSignal) {
    if (status === 'verified' && data && turn === this.owner && this.available(turn)) {
      const {screen,elements} = data;
      if (Object.keys(data).length === 2 && typeof screen === 'string' && uuid.test(screen) &&
          this.seen.size < 1024 && !this.seen.has(screen.toLowerCase()) &&
          Array.isArray(elements) && elements.length <= 100 && elements.every((e:unknown) => validElement(e,target !== demoTarget)) &&
          (target === demoTarget || ((action === 'open' || elements.length > 0) &&
            elements.every((e:Element) => publicFormat(e.label)))) &&
          new Set(elements.map((e:Element) => e.id)).size === elements.length) {
        this.seen.add(screen.toLowerCase());
        if (elements.length || target === demoTarget) this.snapshot = structuredClone({target,screen,elements});
        return {status,screen,elements};
      }
    }
    if (status === 'blocked' || status === 'unverified') {
      const reason = action === 'inspect' && turn === this.owner && this.available(turn) && inspectionReason(data?.reason);
      if (status === 'unverified') this.uncertain = true;
      return reason ? {status, reason} : {status};
    }
    this.uncertain = true;
    return {status:status === 'timeout' || status === 'disconnected' ? status : 'unverified'};
  }
}
