import { expect, test } from 'bun:test';
import { fitView, imagePoint, moveView } from './image-view.js';

test('координаты оригинала учитывают поля и перемещение при щипке', () => {
  const view = fitView(320, 480, 1600, 800);
  const from = { x: 120, y: 220 }, to = { x: 150, y: 240 };
  expect(imagePoint(view, from)).toEqual({ x: 600, y: 300 });
  expect(imagePoint(moveView(view, from, to, 5), to)).toEqual({ x: 600, y: 300 });
});

test('панорама ограничена краем, узкая сторона остаётся по центру', () => {
  const view = fitView(800, 400, 200, 800);
  const start = { x: 400, y: 200 };
  const moved = moveView(view, start, { x: -200, y: -900 }, 2);
  expect(imagePoint(moved, { x: 400, y: 400 })).toEqual({ x: 100, y: 800 });
  expect(moveView(moved, start, start, 0.5)).toEqual(view);
});
