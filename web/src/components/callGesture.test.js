import { expect, test } from 'bun:test';
import { callGesture } from './callGesture.js';

const point = (up, right = 0, pointerId = 1) => ({ pointerId, clientX: 20 + right, clientY: 500 - up });

test('дрожание пальца оставляет тап, короткий свайп возвращает панель без клика', () => {
  const drag = callGesture(point(0), 400);
  expect(drag.follow(point(4, 4)).moved).toBe(false);
  expect(drag.follow(point(80))).toEqual({ moved: true, progress: 0.2, expand: false });
  expect(drag.follow(point(0))).toEqual({ moved: true, progress: 0, expand: false });
});

test('раскрытие зависит от конечного смещения, ограниченного высотой экрана', () => {
  const drag = callGesture(point(0), 500);
  expect(drag.follow(point(700)).progress).toBe(1);
  expect(drag.follow(point(96)).expand).toBe(true);
  expect(drag.follow(point(95)).expand).toBe(false);
});

test('на низком экране достаточно 27% пути', () => {
  const drag = callGesture(point(0), 200);
  expect(drag.follow(point(53)).expand).toBe(false);
  expect(drag.follow(point(54)).expand).toBe(true);
  expect(callGesture(point(0), 0).follow(point(100)).expand).toBe(false);
});

test('чужой указатель игнорируется, движение вниз или вбок отменяет тап', () => {
  const drag = callGesture(point(0), 400);
  expect(drag.follow(point(150, 0, 2))).toBeUndefined();
  expect(drag.follow(point(0)).moved).toBe(false);
  for (const p of [point(-120), point(120, -130)]) {
    expect(callGesture(point(0), 400).follow(p)).toEqual({ moved: true, progress: 0, expand: false });
  }
});
