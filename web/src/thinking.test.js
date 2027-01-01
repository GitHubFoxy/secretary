import { expect, test } from 'bun:test';
import { toolLabel } from '../../server/tool-label.js';

test('подписи для Codex, Claude и ACP', () => {
  for (const tool of ['Bash', 'shell', 'execute', 'exec', 'exec_command', 'run_command'])
    expect(toolLabel(tool)).toBe('Запуск команды');
  for (const tool of ['send', 'mcp__secretary__send'])
    expect(toolLabel(tool)).toBe('Отправка сообщения агенту');
  expect(toolLabel('Edit')).toBe('Изменение файла');
  expect(toolLabel('Read')).toBe('Чтение файла');
  expect(toolLabel('read')).toBe('Чтение данных');
  expect(toolLabel('mcp__secretary__read')).toBe('Чтение переписки');
});

test('неизвестные имена и данные не попадают в подпись', () => {
  for (const tool of ['mcp__secretary__send SECRET=42', 'constructor', '__proto__', null])
    expect(toolLabel(tool)).toBe('Вызов инструмента');
});

test('инструменты Secretary с префиксом MCP и без него', () => {
  const tools = {
    delegate: 'Делегирование задачи',
    hide: 'Изменение видимости агента',
    recall: 'Поиск в истории',
    publish_html: 'Публикация HTML',
    schedule_add: 'Создание расписания',
    schedule_list: 'Просмотр расписаний',
    schedule_remove: 'Удаление расписания',
    sudo_run: 'Запуск команды с sudo',
    camera_frame: 'Получение кадра с камеры',
    list: 'Список агентов',
    stop: 'Остановка агента',
    send_file: 'Отправка файла', send_album: 'Отправка альбома',
    apps: 'Работа с приложениями',
    report_issue: 'Отправка отчёта об ошибке',
    request_secret: 'Запрос секрета',
    skill_propose: 'Предложение навыка',
  };
  for (const [name, label] of Object.entries(tools)) {
    expect(toolLabel(name)).toBe(label);
    expect(toolLabel('mcp__secretary__' + name)).toBe(label);
  }
});

test('веб-инструменты, Codex и ACP используют фиксированные подписи', () => {
  for (const prefix of ['', 'mcp__parallel__']) {
    expect(toolLabel(prefix + 'web_search')).toBe('Поиск в интернете');
    expect(toolLabel(prefix + 'web_fetch')).toBe('Загрузка страницы');
  }
  expect(toolLabel('view_image')).toBe('Просмотр изображения');
  expect(toolLabel('write_stdin')).toBe('Ввод в терминал');
  expect(toolLabel('read_file')).toBe('Чтение файла');
  expect(toolLabel('grep_search')).toBe('Поиск по файлам');
  expect(toolLabel('list_dir')).toBe('Просмотр каталога');
  expect(toolLabel('switch_mode')).toBe('Смена режима');
  expect(toolLabel('think')).toBe('Обдумывание задачи');
  for (const name of ['mcp__parallel__web_fetch?token=SECRET', 'write_stdin SECRET', 'mcp__parallel__send'])
    expect(toolLabel(name)).toBe('Вызов инструмента');
});
