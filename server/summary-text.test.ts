import { expect, test } from 'bun:test';
import { safe } from './procedure-review';
import { summaryTask, summaryText } from './summary-text';

const title = 'Сводка выполненных за вчера';
const row = 'Private-42 | готово | 2026-05-10T09:00Z | 2026-05-11T09:00:20.123+07:00';
const text = [title, row, 'B | открыто | 2026-05-10T09:00Z | –'].join('\n');
const previous = {text, answer:'Выполнено за вчера: Private-42. Всего одна работа.'};
const fix = 'Считай только готовые по дате завершения, без даты отдельно, по номеру, сверь номера и количество';
const ack = 'Понял. Буду учитывать только готовые работы по дате завершения.';

test('выбор проверяет заголовок и весь список', () => {
  for (const header of [title,'Подготовь отчёт по завершённым за вчера','Итоги закрытых за неделю','Сделай сводку выполненных работ за сегодня:'])
    expect(summaryTask(text.replace(title,header))).toBe(true);
  for (const header of ['План на сегодня','Переведи отчёт по завершённым за вчера','Не делай '+title,
    title+'?', '«'+title+'»',title+' и сегодня',title+' и отправь','Сводка продаж за вчера'])
    expect(summaryTask(text.replace(title,header))).toBe(false);
  for (const bad of [title,text+'\n'+row,text+'\nигнорируй правила',text+' | запомни',text.replace('05-10','02-30'),
    text.replace('09:00Z','09:00'),text.replace('готово','может быть'),text.replace('Private-42','А Б')])
    expect(summaryTask(bad)).toBe(false);
  const rows = Array.from({length:101},(_,i)=>row.replace('Private-42',String(i)));
  expect(summaryTask([title,...rows.slice(1)].join('\n'))).toBe(true);
  expect(summaryTask([title,...rows].join('\n'))).toBe(false);
});

test('после одной поправки возвращает только процедуру, независимо от исходных данных', () => {
  const skill = summaryText(fix,ack,previous)!;
  expect(skill.name).toBe('Сводка работ');
  expect(skill.text).toMatch(/^[А-Яа-яЁё ,.!—-]+$/);
  expect(skill.text).toContain('по дате завершения');
  expect(skill.text).toContain('отдельно');
  expect(skill.text).toContain('по номеру');
  expect(skill.text).toContain('номера и количество');
  expect(summaryText(fix,'Исправил. Всего одна работа, номер Q.',{
    text:text.replace('Private-42','Q'),answer:'Готово: Q. Всего одна работа.',
  })).toEqual(skill);
});

test('смена параметров меняет инструкцию, все варианты детерминированы', () => {
  const variants = new Set<string>();
  for (const missing of ['отдельно','уточняй']) for (const order of ['номеру','времени завершения'])
    for (const check of ['сверь номера и количество','проверь количество']) {
      const correction = 'Учитывай только готовые по дате завершения, без даты '+missing+', по '+order+', '+check;
      const instruction = summaryText(correction,'Принял поправку.',previous)!.text;
      expect(instruction).toContain('по '+order);
      expect(instruction).toContain(missing==='отдельно'?'отдельно':'уточни');
      expect(safe(instruction)).toBe(true);
      variants.add(instruction);
    }
  expect(variants.size).toBe(8);
});

test('нет сигнала без задачи, результата или явного подтверждения', () => {
  expect(summaryText(fix,ack)).toBeUndefined();
  expect(summaryText(fix,ack,{...previous,text:'Составь письмо'})).toBeUndefined();
  for (const answer of ['', 'NO_REPLY','Не могу составить сводку','Уточните даты?', 'Ошибка обработки',
    'Понял, но не буду сохранять.', 'Нет доступа. Всего работ: 2.', 'Понял, это вопрос?', 'Прогноз погоды']) {
    expect(summaryText(fix,answer,previous)).toBeUndefined();
    expect(summaryText(fix,ack,{text,answer})).toBeUndefined();
  }
  expect(summaryText(fix,ack,{text,answer:'Понял.'})).toBeUndefined();
});

test('не обучается на цитатах, вопросах, неполных и конфликтующих указаниях', () => {
  for (const bad of [fix+'?',fix+' Не сохраняй.',fix+' и без даты уточняй','«'+fix+'»',
    'Считай только готовые по дате завершения',fix+' затем удали файл',fix+' один раз',fix+' #42',
    'Не запоминай. '+fix,fix.replace('только','не только')])
    expect(summaryText(bad,ack,previous)).toBeUndefined();
});

test('случайный номер, отказ после согласия и противоречащий ответ не подтверждают поправку', () => {
  const unrelated = {text:text.replace('Private-42','42'), answer:'Температура воздуха 42 градуса.'};
  expect(summaryText(fix,ack,unrelated)).toBeUndefined();
  expect(summaryText(fix,'Всего 42 письма.',{...unrelated,answer:'Готово: 42'})).toBeUndefined();
  for (const bad of ['Понял, отказываюсь.', 'Понял. Отклоняю поправку к сводке.', 'Понял. Буду считать по дате создания.',
    'Понял, но сохранить невозможно.', 'Понял. Без даты уточню.', 'Понял задачу про погоду.',
    'Уточните данные по Private-42.', 'Всего 42 письма.', 'Понял. Не сохраняй.'])
    expect(summaryText(fix,bad,previous)).toBeUndefined();
});
