export const toolLabels = {
  android_action: 'Действие на Android',
  list: 'Показать треды', send: 'Отправить сообщение', read: 'Прочитать тред',
  memory_search: 'Найти в памяти', auto_skill: 'Применить навык сводки',
  stop: 'Остановить выполнение в треде', recall: 'Найти в истории',
  schedule_list: 'Показать расписания', schedule_add: 'Создать расписание',
  schedule_remove: 'Удалить расписание', note_list: 'Показать заметки',
  note_get: 'Прочитать заметку', note_save: 'Сохранить заметку',
  send_file: 'Отправить файл', camera_frame: 'Запросить кадр камеры',
  delivery: 'Проверить последнюю отправку',
};

const labels = {
  action: 'Действие', target: 'Приложение', id: 'Идентификатор', session_id: 'Номер треда', message: 'Сообщение', text: 'Текст',
  query: 'Поисковый запрос', limit: 'Количество сообщений', hidden: 'Только скрытые',
  cron: 'Повторять (cron, время сервера)', at: 'Однократно (ISO 8601 с часовым поясом)',
  title: 'Заголовок', content: 'Содержание', body: 'Текст заметки', name: 'Название',
  path: 'Путь к файлу', albumId: 'Серия фотографий', caption: 'Подпись', note_id: 'Номер заметки',
};

const secret = /secret(?!ary)|password|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|bearer\s+|sk-[\w-]{12,}/i;

export function availableTools(tools = []) {
  return tools.filter(({name, inputSchema: schema}) =>
    Object.hasOwn(toolLabels, name) && schema?.properties &&
    (name !== 'send' || Object.hasOwn(schema.properties, 'id')) &&
    Object.entries(schema.properties).every(([key, spec]) => !spec.enum?.some(value => secret.test(value)) && !secret.test(key) && /^[a-z][\w-]*$/i.test(key)));
}

export function fieldsFor({name, inputSchema: schema}) {
  return Object.entries(schema.properties)
    .filter(([key]) => name !== 'send' || ['id', 'message', 'text'].includes(key))
    .map(([key, spec]) => ({
      ...spec, key, label: Object.hasOwn(labels, key) ? labels[key] : key,
      thread: (['send','read','stop','delivery'].includes(name) && key === 'id') || (name === 'schedule_add' && key === 'session_id'),
      required: schema.required?.includes(key) || (name === 'send' && key === 'id'),
    }));
}

export function safeArgs(args = {}, fields) {
  if (Object.entries(args).some(([key, value]) =>
    !fields.some(field => field.key === key) || !['boolean','number','string'].includes(typeof value) ||
    (typeof value === 'string' && secret.test(value)))) return null;
  return {...args};
}

export function toolDecision(tool, fields, values, threads) {
  if (!tool || !values) return null;
  const args = {};
  for (const field of fields) {
    const {key, type, required} = field;
    const value = values[key];
    if (value === undefined || value === '') {
      if (required) return null;
      continue;
    }
    if (field.thread && !threads.some(t => t.id === value)) return null;
    if (field.enum && !field.enum.includes(value)) return null;
    if (type === 'integer' || type === 'number') {
      if (!Number.isFinite(value) || (type === 'integer' && !Number.isSafeInteger(value)) ||
          value < field.minimum || value > field.maximum) return null;
    } else if (type === 'boolean') {
      if (typeof value !== 'boolean') return null;
    } else if (typeof value !== 'string' || !value.trim() || value.length < field.minLength ||
        value.length > field.maxLength || secret.test(value)) return null;
    args[key] = value;
  }
  if (tool.inputSchema.required?.some(key => !Object.hasOwn(args, key))) return null;
  if (tool.name === 'schedule_add' && fields.some(f => ['cron','at'].includes(f.key)) &&
      Boolean(args.at) === Boolean(args.cron)) return null;
  return {action:'tool', name:tool.name, args};
}

const actions = {
  start:'Создать поручение', followup:'Дополнить поручение', cancel:'Остановить поручение',
  secretary:'Отправить в чат', status:'Статус поручения', context:'Контекст чата', report:'Последний отчёт',
};

function target(list, id) {
  if (!Number.isSafeInteger(id) || id < 1) return;
  const matches = list.filter(item => item.id === id);
  if (matches.length !== 1) return;
  const item = matches[0];
  return ['#' + id, item.name, item.folder, item.node].filter(Boolean).join(' · ');
}

// Build the read-only summary and the wire decision from the same validated values.
export function reviewProposal(p) {
  const {action, tasks = [], threads = [], tool, preview} = p;
  if (typeof action !== 'string' || !Array.isArray(tasks) || !Array.isArray(threads)) return;
  if (p.thread !== undefined && action !== 'secretary') return;
  if ((action === 'handoff' || action === 'speak') && typeof p.text === 'string' && p.text.trim()) {
    const speak = action === 'speak';
    return {title:speak ? 'Передать ответ для озвучки?' : 'Передать запрос Secretary?',
      rows:[[speak ? p.destination : 'Запрос',p.text]],confirm:speak ? 'Озвучить' : 'Передать',
      decision:{action,task:0,text:''}};
  }
  if (action === 'tool') {
    if (!tool || preview != null || !Array.isArray(p.tools) || !tool.args || Array.isArray(tool.args) || typeof tool.args !== 'object') return;
    const schema = availableTools(p.tools).find(t => t.name === tool.name);
    if (!schema) return;
    const fields = fieldsFor(schema);
    const specialists = threads.filter(t => t.id !== 1 && !t.live);
    const decision = toolDecision(schema, fields, safeArgs(tool.args, fields), specialists);
    if (!decision || Object.keys(decision.args).length !== Object.keys(tool.args).length) return;
    const {name, args} = decision;
    if ((tool.requiresTarget || ['read','stop','send'].includes(name)) && !args.id) return;
    if (name === 'send' && !args.message && !args.text) return;
    if (name === 'android_action' && (!args.action || !args.target)) return;
    const rows = [];
    if (name === 'android_action') rows.push(['', 'На устройстве этого звонка']);
    for (const {key, label, thread} of fields) {
      if (!Object.hasOwn(args, key)) continue;
      const value = thread ? target(threads, args[key]) : String(args[key]);
      if (!value) return;
      rows.push([thread ? 'Чат' : label, value]);
    }
    if (name === 'schedule_add' && args.session_id === undefined) {
      if (!target(threads, 1)) return;
      rows.unshift(['Чат', '#1 · Secretary']);
    }
    return {title:toolLabels[name], rows, decision};
  }
  if (tool || !Object.hasOwn(actions, action)) return;
  const sharing = ['status','context','report'].includes(action);
  if (preview != null && (!sharing || typeof preview !== 'string' || !preview.trim())) return;
  const text = p.text ?? '';
  if (typeof text !== 'string' || text.length > 4000) return;
  if (['start','followup','secretary'].includes(action) && !text.trim()) return;
  const decision = {action, task:0, text};
  const rows = [];
  if (['followup','status','cancel'].includes(action)) {
    const task = target(tasks, p.task);
    if (!task) return;
    decision.task = p.task;
    rows.push(['Поручение',task]);
  }
  if (action === 'secretary') {
    const thread = p.thread === undefined ? 1 : p.thread;
    const chat = target(threads,thread);
    if (!chat) return;
    decision.thread = thread;
    rows.push(['Чат',thread === 1 ? '#1 · Secretary' : chat]);
  }
  if (preview) rows.push(['Голосовому сервису',preview]);
  else if (text) rows.push(['',text]);
  return {title:actions[action],rows,decision,confirm:sharing ? preview ? 'Передать' : 'Посмотреть' : 'Разрешить'};
}
