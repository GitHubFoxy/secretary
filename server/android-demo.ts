export const demoTarget = 'rostics_demo';
export const demoActions = ['open','inspect','click','input','scroll_up','scroll_down','back'];
const elementId = /^[a-z][a-z0-9_]{0,39}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const search = /^(?=.*\p{L})[\p{L} ]{1,40}$/u;

type Element = {id:string; label:string; actions:string[]};
type Screen = {screen:string; elements:Element[]};

function validElement(value:any): value is Element {
  return value && typeof value.id === 'string' && elementId.test(value.id) &&
    typeof value.label === 'string' && value.label.length <= 120 && !!value.label.trim() &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value.label) && Object.keys(value).length === 3 &&
    Array.isArray(value.actions) && value.actions.length <= 2 &&
    value.actions.every((a:unknown) => a === 'click' || a === 'input') &&
    new Set(value.actions).size === value.actions.length;
}

export class Demo {
  private snapshot?: Screen;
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
    const {action,screen,element,text} = args;
    const mutation = action !== 'inspect' && action !== 'open';
    const targeted = action === 'click' || action === 'input';
    const fields = ['action','target','registration'];
    if (mutation) fields.push('screen');
    if (targeted) fields.push('element');
    if (action === 'input') fields.push('text');
    if (!demoActions.includes(action) || !this.available(turn) ||
        Object.keys(args).length !== fields.length || !fields.every(k => Object.hasOwn(args,k)) ||
        (mutation && (!this.snapshot || this.snapshot.screen !== screen)) ||
        (targeted && !this.snapshot?.elements.some(e => e.id === element && e.actions.includes(action))) ||
        (action === 'input' && (typeof text !== 'string' || !search.test(text))))
      throw Error('Недопустимые параметры Android или устаревший экран');
    return {...(mutation && {screen}), ...(targeted && {element}), ...(action === 'input' && {text})};
  }

  finish(status:string, data:any, turn?:AbortSignal) {
    if (status === 'verified' && turn === this.owner && this.available(turn)) {
      const {screen,elements} = data;
      if (Object.keys(data).length === 2 && typeof screen === 'string' && uuid.test(screen) &&
          this.seen.size < 1024 && !this.seen.has(screen.toLowerCase()) &&
          Array.isArray(elements) && elements.length <= 100 && elements.every(validElement) &&
          new Set(elements.map((e:Element) => e.id)).size === elements.length) {
        this.seen.add(screen.toLowerCase());
        this.snapshot = structuredClone({screen,elements});
        return {status,screen,elements};
      }
    }
    if (status === 'blocked') return {status};
    this.uncertain = true;
    return {status:status === 'timeout' || status === 'disconnected' ? status : 'unverified'};
  }
}
