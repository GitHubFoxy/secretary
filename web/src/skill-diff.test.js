import { expect, test } from 'bun:test';
import { skillDiff } from './skill-diff.js';

test('показывает только изменения с номерами строк исходной и новой версий', () => {
  expect(skillDiff('а\nб\nв\nг', 'а\nв\nд\nг')).toEqual([
    {removed:true, line:2, text:'б'},
    {removed:false, line:3, text:'д'},
  ]);
});

test('отличает завершающий перенос и пробелы от совпадения', () => {
  expect(skillDiff('текст', 'текст')).toEqual([]);
  expect(skillDiff('текст', 'текст\n')).toEqual([{removed:false, line:2, text:''}]);
  expect(skillDiff(' а', 'а').map(c => c.text)).toEqual([' а', 'а']);
});

test('сохраняет весь изменённый блок большого файла без общих краёв', () => {
  const before = 'а\n'.repeat(2000) + 'б';
  const after = 'в\n'.repeat(2000) + 'г';
  expect(skillDiff('начало\n'+before+'\nконец', 'начало\n'+after+'\nконец')).toEqual([
    {removed:true, line:2, text:before},
    {removed:false, line:2, text:after},
  ]);
});
