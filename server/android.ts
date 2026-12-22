import { checkAccess, type Access } from './skill-runtime';

type Send = (event: object) => void;
const targets = ['telegram', 'youtube'];
const actions = ['open', 'swipe_up', 'swipe_down', 'scroll_up', 'scroll_down'];
const nativePermission = 'AccessibilityService';
const sessionPermission = 'android.session';
export const androidSchema = {
  action: {type:'string', enum:['capabilities', ...actions]},
  target: {type:'string', enum:targets},
  registration: {type:'string', description:'Для MCP без привязанного устройства передай registration из capabilities. При смене устройства запроси новое согласие.'},
};

function requirements(action: string, target: string): Access {
  return {capabilities: ['android.' + action, 'app.' + target], permissions:[sessionPermission]};
}

type Registration = {id:string; installed:string[]; access:Access};

export class AndroidActions {
  private devices = new Map<Send, Registration>();
  private pending = new Map<Send, {id:string, finish:(status:string) => void}>();

  register(send: Send, installed: unknown) {
    this.remove(send);
    if (!Array.isArray(installed)) return;
    const apps = targets.filter(t => installed.includes(t));
    // Registration records consent for this connection. Only the plugin can verify the live service.
    this.devices.set(send, {
      id:crypto.randomUUID(), installed:apps,
      access: {
        capabilities:[...actions.map(a => 'android.' + a), ...apps.map(t => 'app.' + t)],
        permissions:[sessionPermission],
      },
    });
  }

  registrationFor(send: Send) {
    return this.devices.get(send)?.id;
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
    if (!args || Object.keys(args).some(k => !['action','target','registration'].includes(k)))
      throw new Error('Недопустимые параметры Android');
    const {action, target, registration} = args;
    const device = source ?? (this.devices.size === 1 ? this.devices.keys().next().value : undefined);
    const current = device && this.devices.get(device);
    if (action === 'capabilities') return {
      devices:this.devices.size, installed:current?.installed.slice() ?? [], actions:actions.slice(), permission:nativePermission,
      available:!!current, busy:!!device && this.pending.has(device), registration:current?.id,
      access:current ? structuredClone(current.access) : {capabilities:[],permissions:[]},
    };
    if (!device || !current) throw new Error('Нужно одно подключённое устройство с включёнными действиями');
    // Compare only after selecting the socket. A registration must never route to another device.
    if ((!source || registration !== undefined) && registration !== current.id)
      throw new Error('Проверьте устройство через capabilities и подтвердите выбор');
    if (!actions.includes(action) || !targets.includes(target)) throw new Error('Недоступная команда или приложение');
    checkAccess(requirements(action, target), current.access);
    if (this.pending.has(device)) throw new Error('Устройство занято');
    const id = crypto.randomUUID();
    const start = performance.now();
    return new Promise((resolve, reject) => {
      const finish = (status:string) => {
        clearTimeout(timer);
        this.pending.delete(device);
        resolve({status, elapsedMs:Math.round(performance.now() - start)});
      };
      const timer = setTimeout(() => finish('timeout'), action === 'open' ? 10000 : 5000);
      this.pending.set(device, {id, finish});
      try {
        device({type:'android_action', id, action, target, expires:Date.now()+5000});
      } catch (error) {
        clearTimeout(timer);
        if (this.pending.get(device)?.id === id) this.pending.delete(device);
        reject(error);
      }
    });
  }
}
