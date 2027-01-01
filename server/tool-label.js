// Названия и summary могут содержать данные пользователя. Выводим только фиксированные подписи.
const labels = {
  bash: 'Запуск команды',
  shell: 'Запуск команды',
  execute: 'Запуск команды',
  exec: 'Запуск команды',
  exec_command: 'Запуск команды',
  run_command: 'Запуск команды',
  run_shell_command: 'Запуск команды',
  write_stdin: 'Ввод в терминал',
  view_image: 'Просмотр изображения',
  read_file: 'Чтение файла',
  list_dir: 'Просмотр каталога',
  list_directory: 'Просмотр каталога',
  read: 'Чтение данных',
  view_file: 'Чтение файла',
  replace_file_content: 'Изменение файла',
  multi_replace_file_content: 'Изменение файла',
  edit_file: 'Изменение файла',
  edit: 'Изменение файла',
  apply_patch: 'Изменение файлов',
  write_file: 'Запись файла',
  write: 'Запись файла',
  write_to_file: 'Запись файла',
  grep_search: 'Поиск по файлам',
  find_by_name: 'Поиск файлов',
  grep: 'Поиск по файлам',
  glob: 'Поиск файлов',
  search: 'Поиск',
  web_search: 'Поиск в интернете',
  web_fetch: 'Загрузка страницы',
  search_web: 'Поиск в интернете',
  read_url_content: 'Загрузка страницы',
  websearch: 'Поиск в интернете',
  webfetch: 'Загрузка страницы',
  fetch: 'Загрузка данных',
  delete: 'Удаление',
  move: 'Перемещение',
  think: 'Обдумывание задачи',
  switch_mode: 'Смена режима',
  task: 'Делегирование задачи',
  delegate: 'Делегирование задачи',
  hide: 'Изменение видимости агента',
  recall: 'Поиск в истории',
  publish_html: 'Публикация HTML',
  schedule_add: 'Создание расписания',
  schedule_list: 'Просмотр расписаний',
  schedule_remove: 'Удаление расписания',
  sudo_run: 'Запуск команды с sudo',
  android_action: 'Действие на Android',
  camera_frame: 'Получение кадра с камеры',
  list: 'Список агентов',
  send: 'Отправка сообщения агенту',
  reply_to_user: 'Ответ пользователю',
  stop: 'Остановка агента',
  send_file: 'Отправка файла',
  send_album: 'Отправка альбома',
  apps: 'Работа с приложениями',
  report_issue: 'Отправка отчёта об ошибке',
  request_secret: 'Запрос секрета',
  skill_propose: 'Предложение навыка',
};

export function publicTool(tool) {
  const name = typeof tool === 'string' ? tool.toLowerCase().replace(/^mcp__secretary__/, '') : '';
  return Object.hasOwn(labels, name) || name === 'mcp__parallel__web_search' || name === 'mcp__parallel__web_fetch' ? tool : 'tool';
}

export function toolLabel(tool) {
  const name = typeof tool === 'string' ? tool.toLowerCase().replace(/^mcp__secretary__/, '') : '';
  if (name === 'mcp__parallel__web_search') return labels.web_search;
  if (name === 'mcp__parallel__web_fetch') return labels.web_fetch;
  if (tool === 'Read') return 'Чтение файла';
  if (tool === 'mcp__secretary__read') return 'Чтение переписки';
  return Object.hasOwn(labels, name) ? labels[name] : 'Вызов инструмента';
}

const actions = {
  pythonQueue:'Чтение состояния очереди', pythonSessions:'Чтение списка сессий',
  pythonSchema:'Проверка структуры базы', pythonDatabase:'Запрос к базе Secretary',
  agents:'Список агентов', conversation:'Чтение переписки агента', assign:'Поручение агенту',
  delegate:'Поручение специалисту', worker:'Поручение воркеру', apps:'Список приложений',
  service:'Проверка службы', secretaryService:'Проверка службы Secretary', logs:'Чтение журнала служб',
  queue:'Проверка состояния очереди', database:'Запрос к SQLite', gitStatus:'Состояние репозитория',
  diff:'Сравнение изменений', log:'История коммитов', ci:'Проверка CI', pr:'Просмотр PR',
  tests:'Запуск проверок', grep:'Поиск по тексту', file:'Чтение файла', directory:'Просмотр каталога',
  health:'Проверка доступности локального сервера',
};

export function actionLabel(code) {
  if (typeof code === 'string' && Object.hasOwn(actions, code)) return actions[code];
}
