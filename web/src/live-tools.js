export const toolLabels = {
  android_action: 'Действие на Android',
  list: 'Показать треды', send: 'Отправить сообщение в тред', read: 'Прочитать тред',
  memory_search: 'Найти в памяти', auto_skill: 'Применить навык сводки',
  stop: 'Остановить выполнение в треде', recall: 'Найти в истории',
  schedule_list: 'Показать расписания', schedule_add: 'Создать расписание',
  schedule_remove: 'Удалить расписание', note_list: 'Показать заметки',
  note_get: 'Прочитать заметку', note_save: 'Сохранить заметку',
  send_file: 'Отправить файл', camera_frame: 'Запросить кадр камеры',
  delivery: 'Запросить квитанцию по последней отправке',
};

const labels = {
  id: 'Идентификатор', session_id: 'Номер треда', message: 'Сообщение', text: 'Текст',
  query: 'Поисковый запрос', limit: 'Количество сообщений', hidden: 'Только скрытые',
  cron: 'Повторять (cron, время сервера)', at: 'Однократно (ISO 8601 с часовым поясом)',
  title: 'Заголовок', content: 'Содержание', body: 'Текст заметки', name: 'Название',
  path: 'Путь к файлу', caption: 'Подпись', note_id: 'Номер заметки',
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
