import { checkAccess } from './skill-runtime';
import { Demo, demoActions, demoTarget } from './android-demo';
import type { Session } from './session';

type Send = (event: object) => void;
const targets = ['telegram', 'youtube'];
const actions = ['open', 'swipe_up', 'swipe_down', 'scroll_up', 'scroll_down'];
const sessionPermission = 'android.session';
export const androidSchema = {
  action: {type:'string', enum:['capabilities', ...actions]},
  target: {type:'string', enum:targets},
  registration: {type:'string', description:'Для MCP без привязанного устройства передай registration из capabilities. При смене устройства запроси новое согласие.'},
};
export const textAndroidSchema = {
  ...androidSchema,
  action:{type:'string',enum:[...new Set([...androidSchema.action.enum,...demoActions])]},
  target:{type:'string',enum:[...targets,demoTarget]},
  screen:{type:'string',description:'Одноразовый UUID из последнего verified для demo. Обязателен кроме open и inspect.'},
  element:{type:'string',description:'Для click и input укажи id элемента с этим действием.'},
  text:{type:'string',description:'Только для input. Поисковый запрос из букв и пробелов.',minLength:1,maxLength:40},
};

type Registration = {id:string; installed:string[]; protocol:number; demo?:Demo; release?:()=>void};

export class AndroidActions {
  private devices = new Map<Send, Registration>();
  private pending = new Map<Send, {id:string, allowed?:()=>boolean, finish:(status:string, data?:object) => void}>();

  register(send: Send, installed: unknown, protocol:unknown = 1) {
    this.remove(send);
    if (installed === null) return;
    if (!Array.isArray(installed) || (protocol !== 1 && protocol !== 2)) throw Error('Недопустимая регистрация Android');
    const apps = targets.filter(t => installed.includes(t));
    const demo = protocol === 2 && installed.includes(demoTarget) ? new Demo() : undefined;
    if (protocol === 2 && apps.length + Number(!!demo) !== installed.length) throw Error('Недопустимые приложения Android');
    const registration = crypto.randomUUID();
    this.devices.set(send, {id:registration, installed:apps, protocol, demo});
    return {registration};
  }

  registrationFor(send: Send) {
    return this.devices.get(send)?.id;
  }

  remove(send: Send) {
    this.devices.get(send)?.release?.();
    this.devices.delete(send);
    this.pending.get(send)?.finish('disconnected');
  }

  check(send: Send, id:unknown) {
    const job = this.pending.get(send);
    return {allowed:!!job && job.id === id && !!job.allowed?.()};
  }

  reply(send: Send, id: string, status: string, data:object = {}) {
    const job = this.pending.get(send);
    if (job && job.id === id) job.finish(['verified','blocked','unverified'].includes(status) ? status : 'unverified', data);
  }

  run(args: any, source?: Send, session?: Pick<Session,'androidTurn'>) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Недопустимые параметры Android');
    const {action, target, registration} = args;
    if (action === 'capabilities' && Object.keys(args).length !== 1) throw Error('Недопустимые параметры Android');
    const device = source ?? (this.devices.size === 1 ? this.devices.keys().next().value : undefined);
    const current = device && this.devices.get(device);
    const turn = !source ? session?.androidTurn : undefined;
    if (action === 'capabilities' && device && current?.demo && turn) {
      current.release ??= current.demo.claim(turn, () => {
        if (this.devices.get(device) !== current) return;
        this.remove(device);
        device({type:'android_revoke',registration:current.id});
      });
    }
    const demo = current?.demo?.available(turn) ? current.demo : undefined;
    const installed = current?.installed.slice() ?? [];
    const availableActions = actions.slice();
    if (demo) {
      installed.push(demoTarget);
      availableActions.push(...demoActions.filter(a => !actions.includes(a)));
    }
    const access = {
      capabilities:[...availableActions.map(a => 'android.' + a), ...installed.map(t => 'app.' + t)],
      permissions:current ? [sessionPermission] : [],
    };
    if (action === 'capabilities') {
      return {
        devices:this.devices.size, installed, actions:availableActions, permission:'AccessibilityService',
        available:!!current, busy:!!device && this.pending.has(device), registration:current?.id,
        protocol:current?.protocol, access:current ? access : {capabilities:[],permissions:[]},
      };
    }
    if (!device || !current) throw new Error('Нужно одно подключённое устройство с включёнными действиями');
    if ((!source || registration !== undefined) && registration !== current.id)
      throw new Error('Проверьте устройство через capabilities и подтвердите выбор');
    if (this.pending.has(device)) throw new Error('Устройство занято');
    const activeDemo = target === demoTarget ? demo : undefined;
    let params = {};
    if (target === demoTarget) {
      if (!activeDemo || !turn) throw Error('Тестовое приложение недоступно');
      params = activeDemo.prepare(args, turn);
    } else {
      if (Object.keys(args).some(k => !Object.hasOwn(androidSchema,k))) throw Error('Недопустимые параметры Android');
      if (!actions.includes(action) || !targets.includes(target)) throw new Error('Недоступная команда или приложение');
    }
    checkAccess({capabilities:['android.' + action, 'app.' + target],permissions:[sessionPermission]}, access);
    current.demo?.invalidate();
    const id = crypto.randomUUID();
    const start = performance.now();
    const expires = Date.now()+5000;
    return new Promise((resolve, reject) => {
      const allowed = activeDemo && (() => Date.now() < expires && activeDemo.available(session?.androidTurn));
      const finish = (status:string, data:object = {}, error?:unknown) => {
        if (this.pending.get(device)?.id !== id) return;
        clearTimeout(timer);
        this.pending.delete(device);
        if (activeDemo && status === 'verified' && Date.now() >= expires) status = 'timeout';
        const result = activeDemo?.finish(status,data,session?.androidTurn) ?? {status};
        if (error !== undefined && !activeDemo) return reject(error);
        resolve({...result, elapsedMs:Math.round(performance.now() - start)});
      };
      const timer = setTimeout(() => finish('timeout'), !activeDemo && action === 'open' ? 10000 : 5000);
      this.pending.set(device, {id, finish, allowed});
      try {
        device({type:'android_action', id, action, target, expires, ...params});
      } catch (error) {
        finish('unverified',{},error);
      }
    });
  }
}
