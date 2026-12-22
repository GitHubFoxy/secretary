import { expect, test } from 'bun:test';
import { taskOutcome } from './task-outcome';

for (const [status, reports] of Object.entries({
  blocked: ['**Блокер:** нужен вход', 'Нет доступа', 'Blocked: login', 'Блокер: нет ключа'],
  failed: ['Ошибка отправки', 'Не удалось сохранить', 'Ход упал: таймаут'],
  cancelled: ['Отменено владельцем', 'Задача отменена', 'Canceled'],
  reported: ['Готово', 'Квитанция проверена, всё выполнено', '{"status":"succeeded"}', 'Блокеров нет, ошибок нет', 'Не отменено', 'Не заблокировано', 'Блокер снят', 'Ошибка исправлена'],
})) for (const text of reports) test(text, () => expect(taskOutcome(text)).toBe(status));
