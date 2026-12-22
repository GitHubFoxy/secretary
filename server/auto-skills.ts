import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';

type Access = { capabilities: string[]; permissions: string[] };
type Rule = { order: 'by_id' | 'by_completion'; missing: 'ask' | 'separate'; verify: 'count' | 'count_and_ids' };
type Version = Rule & { id: number; state: 'pending' | 'approved' | 'rejected' };
const host: Access = { capabilities: ['summary.text'], permissions: [] };

export function checkAccess(required: Access, available: Access) {
  for (const kind of ['capabilities', 'permissions'] as const) {
    if (!Array.isArray(required[kind]) || !Array.isArray(available[kind]) ||
        required[kind].some(name => !available[kind].includes(name)))
      throw new Error('Возможность или разрешение устройства недоступны');
  }
}

function validDate(value: string) {
  return /^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value.slice(0,-1) + ':00.000Z';
}

function summary(text: string) {
  const [title, ...rows] = text.trim().split(/\r?\n/);
  if (!/^(?:(?:сделай|подготовь|составь|покажи) )?(?:сводк[ау]|отчет|итоги) (?:выполненных|завершенных|закрытых)(?: работ| задач)? (?:за )?(?:сегодня|вчера|неделю):?$/.test(title.toLowerCase().replaceAll('ё','е'))) return;
  if (!rows.length || rows.length > 100) return;
  const ids = new Set<string>();
  const normalized = [];
  const completed = [];
  const unknown = [];
  for (const row of rows) {
    const fields = row.split('|').map(v => v.trim());
    const [id, status, created, done] = fields;

    if (fields.length !== 4 || !/^[a-z0-9_-]{1,32}$/i.test(id) || ids.has(id) ||
        !['готово','в работе','открыто'].includes(status) || !validDate(created) ||
        (!['–','-'].includes(done) && !validDate(done))) return;
    ids.add(id);
    const absent = done === '–' || done === '-';
    if (status === 'готово') {
      if (absent) unknown.push(id);
      else completed.push({id, time: Date.parse(done)});
    }
    normalized.push([id.toUpperCase(),status,created,absent ? '-' : done].join('|'));
  }
  const digest = createHash('sha256').update(normalized.sort().join('\n')).digest('hex');
  return {digest, title: title.toLowerCase(), completed, unknown};
}

function control(task: NonNullable<ReturnType<typeof summary>>, rule: Rule, now: number) {
  const {title, completed, unknown} = task;
  if (unknown.length && rule.missing === 'ask') return {ask: unknown};
  const day = 86_400_000;
  const end = (Math.floor(now / day) + (title.includes('вчера') ? 0 : 1)) * day;
  const start = end - (title.includes('неделю') ? 7 : 1) * day;
  const ids = completed.filter(row => row.time >= start && row.time < end)
    .sort((a,b) => (rule.order === 'by_completion' && a.time - b.time) || a.id.localeCompare(b.id,'en'))
    .map(row => row.id);
  return {ids, count: ids.length, separate: unknown};
}

// Only closed vocabulary can reach a turn. Never store or execute model-generated code.
function compile({order, missing, verify}: Rule) {
  if (!['by_id','by_completion'].includes(order) || !['ask','separate'].includes(missing) ||
      !['count','count_and_ids'].includes(verify)) throw new Error('Некорректная процедура');
  const direction = order === 'by_id' ? 'по номеру' : 'по времени завершения, затем по номеру';
  const unknown = missing === 'ask' ? 'уточни даты по ID до составления сводки' : 'выведи эти ID отдельно вне итога';
  const check = verify === 'count' ? 'количество' : 'номера и количество';
  return {
    name: 'summary/completed-period', capabilities: ['summary.text'], permissions: [] as string[],
    instruction: `Считай только готовые работы по дате завершения (четвёртый столбец) за указанный период UTC, исключая правую границу. Если даты нет, ${unknown}. Сортируй ${direction}. Сверь и укажи ${check}. Только текст.`,
  };
}

export class AutoSkills {
  constructor(private db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS summary_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT NOT NULL, missing TEXT NOT NULL, verify TEXT NOT NULL, state TEXT NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS summary_settings (
      id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER DEFAULT 0, active INTEGER, revision INTEGER DEFAULT 0, sample TEXT)`);
    db.run('INSERT OR IGNORE INTO summary_settings(id) VALUES (1)');
  }

  private settings() {
    return this.db.query('SELECT * FROM summary_settings').get() as {
      enabled: number; active: number|null; revision: number; sample: string|null;
    };
  }

  private versions() {
    return this.db.query('SELECT id, direction AS "order", missing, verify, state FROM summary_versions WHERE state != ? ORDER BY id DESC')
      .all('rejected') as Version[];
  }

  view() {
    const {enabled, active, revision} = this.settings();
    return { enabled: !!enabled, active, revision, versions: this.versions().map(v => ({...v, ...compile(v)})) };
  }

  private previous?: { digest: string; time: number };

  // Only the next completed Owner turn can correct a summary. Restart closes the window.
  finish(text?: string, now = Date.now()) {
    const previous = this.previous;
    this.previous = undefined;
    if (!text) return;
    const {enabled, active, sample} = this.settings();
    if (!enabled) return;
    const digest = summary(text)?.digest;
    if (digest) {
      this.previous = {digest, time: now};
      return;
    }
    if (!previous || now - previous.time > 30 * 60_000) return;
    const match = /^считай только готовые по дате завершения, без даты (отдельно|уточняй), по (номеру|времени завершения), (?:сверь|проверь) (номера и количество|количество)[.!]?$/.exec(text.trim().toLowerCase());
    if (!match) return;
    const order = match[2] === 'номеру' ? 'by_id' : 'by_completion';
    const missing = match[1] === 'уточняй' ? 'ask' : 'separate';
    const verify = match[3] === 'количество' ? 'count' : 'count_and_ids';
    const key = [order,missing,verify].join('/');
    const versions = this.versions();
    if (versions.some(v => v.state === 'pending')) return;
    const same = versions.some(v => v.id === active && v.order === order && v.missing === missing && v.verify === verify);
    const evidence = key + ':' + previous.digest;
    if (!same && sample?.startsWith(key + ':') && sample !== evidence) {
      compile({order, missing, verify});
      this.db.transaction(() => {
        this.db.run("INSERT INTO summary_versions(direction,missing,verify,state) VALUES (?,?,?,'pending')", [order,missing,verify]);
        this.db.run('UPDATE summary_settings SET sample=NULL, revision=revision+1');
      })();
    } else this.db.run('UPDATE summary_settings SET sample=?', [same ? null : evidence]);
  }

  decide(action: string, version: number, revision: number) {
    return this.db.transaction(() => {
      const current = this.settings();
      if (current.revision !== revision) throw new Error('Обновите список навыков');
      let {active, enabled} = current;
      const versions = this.versions();
      const pending = versions.find(v => v.state === 'pending');
      if (action === 'disable' || action === 'enable') {
        enabled = Number(action === 'enable');
        if (!enabled) active = null;
      } else if (enabled && pending && pending.id === version && ['approve','reject'].includes(action)) {
        compile(pending);
        this.db.run('UPDATE summary_versions SET state=? WHERE id=?', [action === 'approve' ? 'approved' : 'rejected', version]);
        if (action === 'approve') active = version;
      } else if (enabled && action === 'restore' && !pending && versions.some(v => v.id === version && v.state === 'approved')) {
        active = version;
      } else throw new Error('Недоступная версия навыка');
      this.db.run('UPDATE summary_settings SET active=?, enabled=?, revision=revision+1, sample=NULL', [active,enabled]);
      this.previous = undefined;
      return active !== current.active;
    })();
  }

  run(text: string, available: Access = host, now = Date.now()) {
    const {active, enabled} = this.settings();
    if (!enabled || !active) return null;
    const task = summary(text);
    if (!task) return null;
    const version = this.versions().find(v => v.id === active && v.state === 'approved');
    if (!version) return null;
    const skill = compile(version);
    checkAccess(skill, available);
    return {...skill, version: active, control: control(task, version, now)};
  }
}
