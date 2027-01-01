export type Provider = {
  start(): Promise<void>;
  stop(): Promise<void>;
  exec(script: string, signal: AbortSignal): Promise<string>;
};
type State = 'starting' | 'running' | 'stopped' | 'error';
export const supportedVM = (platform:string, arch:string) =>
  platform === 'darwin' ? arch === 'arm64' : (platform === 'linux' || platform === 'win32') && arch === 'x64';

export class BackgroundVM {
  private timer?: ReturnType<typeof setTimeout>;
  private transition = Promise.resolve();
  private users = 0;
  private state: State = 'stopped';
  private error?: string;
  publish?: (frame:object)=>void;
  constructor(private provider:Provider, private idleMs = 600_000) {}

  snapshot() { return {type:'vmStatus', state:this.state, error:this.error}; }
  private set(state:State, message?:string) {
    this.state = state;
    this.error = message?.slice(0,400);
    this.publish?.(this.snapshot());
  }
  private serialize(action:()=>Promise<void>) {
    const next = this.transition.then(action);
    this.transition = next.catch(()=>{});
    return next;
  }
  private idle() {
    clearTimeout(this.timer);
    if (!this.users) this.timer = setTimeout(()=>void this.stop().catch(()=>{}), this.idleMs);
  }
  async use<T>(action:(exec:Provider['exec'])=>Promise<T>) {
    this.users++;
    clearTimeout(this.timer);
    try {
      await this.serialize(async()=>{
        if (this.state === 'running') return;
        this.set('starting');
        try {
          await this.provider.start();
          const output = await this.provider.exec('set -e; test "$(uname -s)" = Linux; test -w /workspace; echo secretary-ready',AbortSignal.timeout(60_000));
          if (!output.includes('secretary-ready')) throw Error('Linux не подтвердил готовность рабочей папки');
          this.set('running');
        } catch(e) {
          this.set('error', e instanceof Error ? e.message : 'Не удалось запустить Linux');
          throw e;
        }
      });
      return await action((script,signal)=>this.provider.exec('cd /workspace || exit 1\n'+script,signal));
    } finally { this.users--; this.idle(); }
  }
  stop() {
    return this.serialize(async()=>{
      if (this.users) return;
      clearTimeout(this.timer);
      try { await this.provider.stop(); this.set('stopped'); }
      catch(e) { this.set('error','Не удалось остановить фоновую машину'); this.idle(); throw e; }
    });
  }
}
