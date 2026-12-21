// A provider summary may quote inputs. Only short public activity headings
// with a known vocabulary can cross the same boundary as tool labels.
const words = new Set((
  'проверяю проверка изучаю изучение анализирую анализ читаю чтение ищу поиск готовлю подготовка сверяю сравниваю сравнение ' +
  'запускаю запуск выполняю обновляю исправляю проверил проверила проверены проверяем проверю ' +
  'состояние состояния статус статуса очередь очереди сообщений задачи задач службы службу сервер сервера подключение подключения ' +
  'результаты результатов ответ ответа план плана решение решения изменения изменений код кода проект проекта ' +
  'ошибки ошибок ошибку причину причины файл файлы файлов тесты тестов проверки сборку сборки ' +
  'список агентов специалиста данные данных историю истории журнал журнала событий документацию и в на для по с ' +
  'checking reviewing reading preparing comparing inspecting verifying planning running testing analyzing searching updating fixing investigating ' +
  'the and for of in with a current pending local service server health status connection state queue message messages task tasks ' +
  'agents agent list history changes results tests test files file code build project plan next steps implementation issue errors error logs response documentation'
).split(' '));

export function publicHeading(value) {
  if (typeof value !== 'string' || value.length > 2000) return;
  const heading = value.trim().split('\n', 1)[0].replace(/^\*\*([^*]+)\*\*$/, '$1').trim();
  if (!heading || heading.length > 120) return;
  const tokens = heading.toLowerCase().replace(/[.…]$/, '').split(/ +/);
  if (tokens.length >= 2 && tokens.every(word => words.has(word))) return heading;
}
