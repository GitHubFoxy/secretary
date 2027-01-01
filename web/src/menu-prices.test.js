import {test, expect} from 'bun:test';
import {spicyPrices} from './menu-prices.js';

test('две цены соуса, состав с соусом и исключение наггетсов', () => {
  const items = [
    {name:'Острые крылья',price:249}, {name:'Сырный соус',price:49},
    {name:'Соус сырный',price:39}, {name:'Острые стрипсы, сырный соус',price:269},
    {name:'Острый бургер, наггетсы',price:140}, {name:'Крылья',price:69}
  ];
  expect(spicyPrices(items)).toEqual([
    {name:'Острые стрипсы, сырный соус',price:269},
    {name:'Острые крылья',price:288,extra:39},
    {name:'Острые крылья',price:298,extra:49},
  ]);
  expect(spicyPrices(items.slice(0,1))).toEqual([]);
});
