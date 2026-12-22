type Send = (event: object) => void;
const targets = ['telegram', 'youtube'];
const actions = ['open', 'swipe_up', 'swipe_down', 'scroll_up', 'scroll_down'];
export const androidSchema = {
  action: {type:'string', enum:['capabilities', ...actions]},
  target: {type:'string', enum:targets},
};

export class AndroidActions {
  private devices = new Map<Send, string[]>();
  private pending = new Map<Send, {id:string, finish:(status:string) => void}>();

  register(send: Send, installed: unknown) {
    this.remove(send);
    if (Array.isArray(installed)) this.devices.set(send, targets.filter(t => installed.includes(t)));
  }

  remove(send: Send) {
    this.devices.delete(send);
    this.pending.get(send)?.finish('disconnected');
  }

  reply(send: Send, id: string, status: string) {
    const job = this.pending.get(send);
    if (job && job.id === id) job.finish(['verified','blocked','unverified'].includes(status) ? status : 'unverified');
  }

  run(args: any, source?: Send) {
    if (!args || Object.keys(args).some(k => k !== 'target' && k !== 'action')) throw new Error('Недопустимые параметры Android');
    const device = source ?? (this.devices.size === 1 ? this.devices.keys().next().value : undefined);
    const installed = device && this.devices.get(device);
    if (args.action === 'capabilities') return {
      devices:this.devices.size, installed:installed ?? [], actions, permission:'AccessibilityService',
      available:!!installed, busy:!!device && this.pending.has(device),
    };
    if (!device || !installed) throw new Error('Нужно одно подключённое устройство с включёнными действиями');
    if (!actions.includes(args.action) || !installed.includes(args.target)) throw new Error('Недоступная команда или приложение');
    if (this.pending.has(device)) throw new Error('Устройство занято');
    const id = crypto.randomUUID();
    const start = performance.now();
    return new Promise(resolve => {
      const finish = (status:string) => {
        clearTimeout(timer);
        this.pending.delete(device);
        resolve({status, elapsedMs:Math.round(performance.now() - start)});
      };
      const timer = setTimeout(() => finish('timeout'), args.action === 'open' ? 10000 : 5000);
      this.pending.set(device, {id, finish});
      device({type:'android_action', id, action:args.action, target:args.target, expires:Date.now()+5000});
    });
  }
}
