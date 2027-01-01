import { expect, test } from 'bun:test';
import { clipboardImages } from './clipboard-images.js';

test('reads images from files or file items without duplicating them', () => {
  const image = new File(['image'], 'image.png', {type:'image/png'});
  const item = {kind:'file', type:'image/png', getAsFile:() => image};
  expect(clipboardImages({files:[image], items:[item]})).toEqual([image]);
  expect(clipboardImages({files:[], items:[item]})).toEqual([image]);
  expect(clipboardImages({files:[], items:[{...item, getAsFile:() => null}, {kind:'string', type:'text/plain'}]})).toEqual([]);
  expect(clipboardImages(null)).toEqual([]);
});

test('несколько одноимённых изображений сохраняют порядок, текст не создаёт дубликаты', () => {
  const files = ['a', 'b'].map(content => new File([content], 'image.png', {type:'image/png'}));
  const items = [{kind:'string', type:'text/plain'}, ...files.map(file => ({kind:'file', type:file.type, getAsFile:() => file}))];
  for (const data of [{files, items}, {items}]) {
    const images = clipboardImages(data);
    expect(images).toHaveLength(2);
    expect(images[0]).toBe(files[0]);
    expect(images[1]).toBe(files[1]);
  }
});
