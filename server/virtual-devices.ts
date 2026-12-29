import { setTimeout as delay } from 'node:timers/promises';

export type Action = 'video' | 'cool';
type Video = { id: string; seconds: number };
type Snapshot = Video & { active: boolean; capturedAt: number };
const maxAgeMs = 5_000;

// Состояние и задержки принадлежат одной виртуальной комнате.
export class VirtualRoom {
  helium: Snapshot | null | undefined;
  lg: (Video & { playing: boolean }) | null = null;
  cooling = false;
  readonly delayMs: Record<Action, number> = { video: 0, cool: 0 };

  readHelium() {
    if (this.helium === undefined)
      return { id: 'demo', seconds: 42, active: true, capturedAt: Date.now() };
    return this.helium && { ...this.helium };
  }

  play({ id, seconds }: Video) {
    this.lg = { id, seconds, playing: true };
  }

  // Закрытый набор операций. Никаких аргументов из запроса.
  cli(operation: 'cool' | 'status') {
    if (operation === 'cool') this.cooling = true;
    return this.cooling ? 'cool' : 'off';
  }
}

function fresh(video: Snapshot | null): video is Snapshot {
  if (!video || video.active !== true || typeof video.id !== 'string' || !video.id.trim()) return false;
  const age = Date.now() - video.capturedAt;
  return Number.isFinite(video.seconds) && video.seconds >= 0 &&
    Number.isFinite(video.capturedAt) && age >= 0 && age <= maxAgeMs;
}

export function validated(input: Action[]): Action[] {
  if (!Array.isArray(input) || input.length > 2) return [];
  const actions = Array.from(input);
  if (!actions.every(a => a === 'video' || a === 'cool')) return [];
  return new Set(actions).size === actions.length ? actions : [];
}

export class VirtualDevices {
  private readonly allowed: Set<Action>;

  constructor(allowed: Action[], private readonly room = new VirtualRoom()) {
    this.allowed = new Set(validated(allowed));
  }

  async run(plan: Action[], signal: AbortSignal, authorized: () => boolean): Promise<string> {
    const actions = validated(plan);
    if (!actions.length || actions.some(a => !this.allowed.has(a)))
      return 'Имитация не запущена. План недопустим или не разрешён.';

    const permission = () => {
      if (signal.aborted) return 'отменено';
      let granted = false;
      try { granted = authorized() === true; } catch { return 'нет разрешения'; }
      return signal.aborted ? 'отменено' : granted ? null : 'нет разрешения';
    };

    const execute = async (action: Action) => {
      const denied = permission();
      if (denied) return denied;
      const room = this.room;
      try {
        const video = action === 'video' ? room.readHelium() : null;
        const ms = room.delayMs[action];
        if (ms > 0) await delay(ms, undefined, { signal });
        else await Promise.resolve();

        const stopped = permission();
        if (stopped) return stopped;
        if (action === 'video') {
          if (!fresh(video)) return 'нет свежих данных об активном видео Helium';
          const current = room.readHelium();
          if (!fresh(current) || current.id !== video.id || current.seconds !== video.seconds)
            return 'контекст Helium изменился, видео не запускалось';
          const revoked = permission();
          if (revoked) return revoked;
          room.play({ id: video.id, seconds: video.seconds });
          const state = room.lg;
          return state?.playing === true && state.id === video.id && state.seconds === video.seconds
            ? 'воспроизведение с позиции Helium подтверждено' : 'воспроизведение не подтверждено';
        }
        room.cli('cool');
        return room.cli('status') === 'cool' ? 'охлаждение подтверждено' : 'охлаждение не подтверждено';
      } catch {
        return signal.aborted ? 'отменено' : 'результат не подтверждён';
      }
    };

    const results = await Promise.all(actions.map(async action =>
      (action === 'video' ? 'LG' : 'Кондиционер') + ' — ' + await execute(action) + '.'));
    return 'Имитация. ' + results.join(' ');
  }
}
