import {existsSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const kinds = ['module', 'component', 'shared', 'integration', 'test', 'mixed'];
type Pair = {kind: string, previous: number, selected: number, full: number, missed: boolean};
type Pilot = {start: number, pairs: Pair[]};

function percentile(values: number[], p: number) {
  values.sort((a,b) => a-b);
  return values[Math.ceil(values.length * p) - 1];
}

export function report(pairs: Pair[]) {
  return ['all', ...kinds].flatMap(kind => {
    const samples = pairs.filter(row => kind === 'all' || row.kind === kind);
    if (!samples.length) return [];
    const rows = samples.filter(row => !row.missed);
    const n = rows.length;
    const misses = samples.length - n;
    if (!n) return [{kind, n, misses, x10:false}];
    const savedMs = rows.reduce((sum, r) => sum + r.previous - r.selected, 0);
    const ratios = rows.map(r => r.previous / r.selected).sort((a,b) => a-b);
    const median = (ratios[Math.floor(n/2)] + ratios[Math.floor((n-1)/2)]) / 2;
    return [{
      kind, n, savedMs, savedPercent: 100 * savedMs / rows.reduce((sum,r) => sum + r.previous, 0),
      median, x10: kind !== 'all' && n >= 10 && median >= 10,
      fullRatio: rows.reduce((sum,r) => sum + r.full, 0) / rows.reduce((sum,r) => sum + r.selected, 0),
      p95Before: percentile(rows.map(r => r.previous), .95),
      p95After: percentile(rows.map(r => r.selected), .95),
      misses,
    }];
  });
}

function pilotFile() {
  const dir = Bun.spawnSync(['git','rev-parse','--absolute-git-dir']);
  if (!dir.success) throw Error('Нет локального каталога Git');
  return join(dir.stdout.toString().trim(), 'test-changed-pilot.json');
}

function readPilot(file: string): Pilot {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {start:Date.now(), pairs:[]};
}

export function missedRegression() {
  const file = pilotFile();
  return existsSync(file + '.blocked') || readPilot(file).pairs.some(row => row.missed);
}

export function pilot(args: string[]) {
  const file = pilotFile();
  const lock = file + '.lock';
  writeFileSync(lock, '', {flag:'wx', mode:0o600});
  try {
    const state = readPilot(file);
    const [action, kind, a, b, c, status] = args;
    const blocked = file + '.blocked';
    if (action === '--confirm-fixed' && args.length === 1) {
      if (existsSync(file) || !existsSync(blocked)) throw Error('Сначала завершите пилот с пропуском через --finish');
      unlinkSync(blocked);
      return;
    }
    if (action === '--finish' && args.length === 1) {
      console.table(report(state.pairs));
      if (state.pairs.some(row => row.missed)) writeFileSync(blocked, '', {mode:0o600});
      if (existsSync(file)) unlinkSync(file);
      if (existsSync(blocked)) console.log('Выбор заблокирован. После исправления и проверки выполните --confirm-fixed');
      return;
    }
    if (existsSync(blocked)) throw Error('Пропуск требует исправления и подтверждения');
    const [previous, selected, full] = [a,b,c].map(Number);
    if (action !== '--record' || args.length !== 6 || !kinds.includes(kind) ||
        ![previous, selected, full].every(n => Number.isSafeInteger(n) && n > 0) ||
        !['ok','miss'].includes(status)) throw Error('--record CLASS BEFORE_MS SELECTED_MS FULL_MS ok|miss');
    if (state.pairs.length >= 100 || Date.now() - state.start >= 14 * 86400000 || state.pairs.some(r => r.missed))
      throw Error('Пилот остановлен. Подведите итог через --finish');
    state.pairs.push({kind, previous, selected, full, missed:status === 'miss'});
    writeFileSync(file + '.tmp', JSON.stringify(state), {mode:0o600});
    renameSync(file + '.tmp', file);
    console.log('Пар:', state.pairs.length);
  } finally {
    if (existsSync(lock)) unlinkSync(lock);
  }
}
