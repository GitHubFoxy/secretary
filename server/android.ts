import { checkAccess } from './skill-runtime';
import { AndroidControl, controlActions, demoTarget } from './android-control';
import type { Session } from './session';

type Send = (event: object) => void;
const targets = ['telegram', 'youtube'];
const actions = ['open', 'swipe_up', 'swipe_down', 'scroll_up', 'scroll_down'];
const extendedActions = [...new Set([...actions,...controlActions])];
const sessionPermission = 'android.session';
const allAppsCapability = 'android.allApps';
export const androidSchema = {
  action: {type:'string', enum:['capabilities', ...actions]},
  target: {type:'string', enum:targets},
  registration: {type:'string', description:'Для MCP без привязанного устройства передай registration из capabilities. При смене устройства запроси новое согласие.'},
};
const textAndroidSchema = {
  ...androidSchema,
  action:{type:'string',enum:['capabilities',...extendedActions]},
  target:{type:'string',enum:[...targets,demoTarget]},
  screen:{type:'string',description:'Одноразовый UUID из последнего verified. Обязателен кроме open и inspect.'},
  element:{type:'string',description:'Для click и input укажи id элемента с этим действием.'},
  text:{type:'string',description:'Только для input. Поисковый запрос из букв и пробелов.',minLength:1,maxLength:40},
};

const maxPackageLength = 255;
const packageName = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
function validPackage(value:unknown): value is string {
  return typeof value === 'string' && value.length <= maxPackageLength && packageName.test(value);
}

function packageControl(protocol:unknown) {
  return protocol === 3 || protocol === 4;
}

const packageSchema = {
  ...textAndroidSchema,
  action:{type:'string',enum:['capabilities',...controlActions]},
  target:{type:'string',maxLength:maxPackageLength,pattern:packageName.source,description:'Точное имя пакета. В v3 только из installed. В v4 не угадывай и не перебирай пакеты.'},
};

const frameActions = ['open','screenshot','screenshot_next'];
const frameSchema = {
  ...androidSchema,
  target:packageSchema.target,
  action:{type:'string',enum:['capabilities',...frameActions]},
  screen:{type:'string',description:'Для screenshot_next обязательно передай одноразовый screen последнего кадра.'},
};

type Registration = {frames?:{count:number; next?:string; opened?:boolean}; turn?:AbortSignal; id:string; target?:string; installed:string[]; protocol:number; reserved?:boolean; control?:AndroidControl; release?:()=>void};

export class AndroidActions {
  private ended = new WeakMap<AbortSignal,string>();
  private devices = new Map<Send, Registration>();
  private pending = new Map<Send, {id:string, allowed?:()=>boolean, finish:(status:string, data?:object) => void}>();

  register(send: Send, installed: unknown, protocol:unknown = 1, allApps?:unknown, screenshot?:unknown) {
    this.remove(send, 'revoked');
    if (protocol === 4) {
      if (allApps !== true || !Array.isArray(installed) || installed.length !== 0)
        throw Error('Для Android v4 нужны allApps: true и пустой installed');
    } else {
      if (allApps !== undefined && allApps !== false) throw Error('Для всех приложений нужен Android v4');
      if (installed === null) return;
      if (!Array.isArray(installed) || (protocol !== 1 && protocol !== 2 && protocol !== 3))
        throw Error('Недопустимая регистрация Android');
    }
    const apps = packageControl(protocol)
      ? installed.filter(validPackage)
      : [...targets,...(protocol === 2 ? [demoTarget] : [])].filter(t => installed.includes(t));
    if (protocol !== 1 && (new Set(apps).size !== installed.length || (protocol === 3 && !apps.length)))
      throw Error('Недопустимые приложения Android');
    if (screenshot !== undefined && (screenshot !== true || protocol !== 3 || apps.length !== 1 ||
        !['ru.kfc.kfc_delivery','sample.catalog'].includes(apps[0])))
      throw Error('Недопустимый доступ к снимкам');
    const control = packageControl(protocol) || apps.includes(demoTarget) ? new AndroidControl() : undefined;
    const registration = crypto.randomUUID();
    this.devices.set(send, {id:registration, installed:apps, protocol, control, frames:screenshot ? {count:0} : undefined});
    return {registration};
  }

  // Only the original WebSocket can reserve this registration, once, at message ingress.
  prepareTurn(peer:Send, registration:unknown) {
    const current = this.devices.get(peer);
    if (!current || !packageControl(current.protocol) || current.id !== registration || current.reserved) return;
    if (this.devices.size !== 1) return this.claim(peer,current,undefined);
    current.reserved = true;
    return Object.assign((turn:AbortSignal | undefined) => {
      if (this.devices.get(peer) === current)
        this.claim(peer,current,this.devices.size === 1 ? turn : undefined);
    }, {frames:!!current.frames});
  }

  revokeControl() {
    for (const [peer,current] of this.devices)
      if (packageControl(current.protocol)) this.claim(peer,current,undefined);
  }

  private claim(device:Send, current:Registration, turn:AbortSignal | undefined) {
    const revoke = () => {
      if (this.devices.get(device) !== current) return;
      this.remove(device, 'revoked');
      device({type:'android_revoke',registration:current.id});
    };
    // An accepted owner request can be restricted or already interrupted.
    if (!turn || turn.aborted) return revoke();
    current.turn = turn;
    current.release ??= current.control?.claim(turn,revoke);
  }

  get textSchema() {
    if (this.devices.size === 1 && this.devices.values().next().value?.frames) return frameSchema;
    return this.devices.size === 1 && packageControl(this.devices.values().next().value?.protocol) ? packageSchema : textAndroidSchema;
  }

  registrationFor(send: Send) {
    return this.devices.get(send)?.id;
  }

  remove(send: Send, reason: 'revoked'|'disconnected' = 'disconnected') {
    const turn = this.devices.get(send)?.turn;
    if (turn && !turn.aborted) this.ended.set(turn, reason);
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
    if (action === 'capabilities' && device && current?.protocol === 2 && turn)
      this.claim(device,current,turn);
    const control = current?.control?.available(turn) ? current.control : undefined;
    const packages = packageControl(current?.protocol);
    const allApps = current?.protocol === 4 && !!control;
    const available = !!current && (!packages || !!control);
    const installed = available ? current.installed.filter(t => control || t !== demoTarget) : [];
    const frames = current?.frames;
    const availableActions = frames && control ? frameActions : packages ? (control ? controlActions : []) : control ? extendedActions : actions;
    const access = {
      capabilities:[...availableActions.map(a => 'android.' + a), ...(allApps ? [allAppsCapability] : installed.map(t => 'app.' + t))],
      permissions:available ? [sessionPermission] : [],
    };
    if (action === 'capabilities') {
      return {
        ...(!current && turn && this.ended.has(turn) ? {reason:this.ended.get(turn)} : {}),
        devices:this.devices.size, installed, ...(allApps && {allApps:true}), actions:availableActions.slice(), permission:'AccessibilityService',
        available, busy:!!device && this.pending.has(device), registration:available ? current.id : undefined,
        protocol:current?.protocol, access:available ? access : {capabilities:[],permissions:[]},
      };
    }
    if (!device || !current) throw new Error('Нужно одно подключённое устройство с включёнными действиями');
    if ((!source || registration !== undefined) && registration !== current.id)
      throw new Error('Проверьте устройство через capabilities и подтвердите выбор');
    if (this.pending.has(device)) throw new Error('Устройство занято');
    const controlled = packages || target === demoTarget;
    const active = controlled ? control : undefined;
    let params = {};
    if (controlled) {
      const allowedTarget = allApps ? validPackage(target) && (!current.target || current.target === target) : installed.includes(target);
      if (!active || !turn || !allowedTarget) throw Error('Приложение недоступно');
      if (frames) {
        const first = action === 'screenshot';
        const opening = action === 'open';
        if (!frameActions.includes(action) || frames.count >= 10 ||
            (opening ? frames.opened : !frames.opened) ||
            (first && frames.count !== 0) ||
            (!opening && !first && (!frames.next || args.screen !== frames.next)) ||
            Object.keys(args).length !== (opening || first ? 3 : 4))
          throw Error('Нет разрешения на этот кадр');
        frames.next = undefined;
        if (!opening) frames.count++;
      } else params = active.prepare(args, turn);
    } else {
      if (Object.keys(args).some(k => !Object.hasOwn(androidSchema,k))) throw Error('Недопустимые параметры Android');
      if (!actions.includes(action) || !targets.includes(target)) throw new Error('Недоступная команда или приложение');
    }
    checkAccess({capabilities:['android.' + action, allApps ? allAppsCapability : 'app.' + target],permissions:[sessionPermission]}, access);
    if (allApps) current.target = target;
    current.control?.invalidate();
    const id = crypto.randomUUID();
    const start = performance.now();
    const capture = frames && action !== 'open';
    const timeout = capture ? 15000 : !active && action === 'open' ? 10000 : 5000;
    const expires = Date.now() + (capture ? timeout : 5000);
    return new Promise((resolve, reject) => {
      let checked = false;
      const authorized = () => Date.now() < expires && !!active?.available(session?.androidTurn) &&
        (!packages || this.devices.size === 1);
      const allowed = active && (() => {
        if ((packages && checked) || !authorized()) return false;
        checked = true;
        return true;
      });
      const finish = (status:string, data:object = {}, error?:unknown) => {
        if (this.pending.get(device)?.id !== id) return;
        clearTimeout(timer);
        this.pending.delete(device);
        if (active && status === 'verified' && Date.now() >= expires) status = 'timeout';
        if (packages && status === 'verified' && (!checked || !authorized())) status = 'unverified';
        if (frames && capture && status === 'verified') {
          const {image,more} = data as any;
          if (Object.keys(data).length === 2 && typeof more === 'boolean' &&
              typeof image === 'string' && image.length <= 450000 && image.startsWith('/9j/') &&
              Buffer.from(image,'base64').toString('base64') === image &&
              Buffer.from(image,'base64').subarray(-2).equals(Buffer.from([255,217]))) {
            if (more && frames.count < 10) frames.next = crypto.randomUUID();
            return resolve({status, image, more:!!frames.next, screen:frames.next});
          }
          status = 'unverified';
        }
        const result = active?.finish(target,action,status,data,session?.androidTurn) ?? {status};
        if (frames) {
          if (action === 'open' && result.status === 'verified') frames.opened = true;
          else this.claim(device,current,undefined);
        }
        if (error !== undefined && !active) return reject(error);
        resolve({...result, elapsedMs:Math.round(performance.now() - start)});
      };
      const timer = setTimeout(() => finish('timeout'), timeout);
      this.pending.set(device, {id, finish, allowed});
      try {
        device({type:'android_action', id, action, target, expires, ...params});
      } catch (error) {
        finish('unverified',{},error);
      }
    });
  }
}
