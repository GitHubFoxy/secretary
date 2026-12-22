export type TaskOutcome = 'blocked' | 'failed' | 'reported' | 'succeeded' | 'cancelled';

// Only an independently verified receipt could establish success. Agent prose cannot.
export function taskOutcome(text: string): TaskOutcome {
  const report = text.toLowerCase().replace(/ё/g, 'е').replace(/[*_`#]/g, '').replace(/\s+/g, ' ');
  const blocked = /блокер|заблокирован[аоы]?|blocked|blocker/;
  const access = /уперся в лимит|нет (?:доступа|прав)|доступ (?:запрещен|закрыт)|нужн[оаы]? (?:подтверждение|разрешение|авторизация)|permission denied/;
  const cancelled = /отменен[аоы]?|отмена|отменил[аи]?|cancelled|canceled/;
  const failed = /ошибка|ход упал|сбой|не удалось|не получилось|не выполнен[аоы]?|провалено|failed|failure|error/;

  function explicit(pattern: RegExp) {
    return new RegExp(String.raw`(?<![\p{L}]|не |без |not |no )(?:${pattern.source})(?!\p{L}|\s*[:—-]?\s*(?:нет(?=\s*[.!?,]|$)|исправлена|устранен|снят|не удалась))`, 'u').test(report);
  }

  if (explicit(blocked) || explicit(access)) return 'blocked';
  if (explicit(failed)) return 'failed';
  if (explicit(cancelled)) return 'cancelled';
  return 'reported';
}
