// Only use explicit names. Never infer the contents of a combo from its title.
export function spicyPrices(items) {
  const cheese = /^(?:сырный соус|соус сырный)$/iu;
  const sauces = items.filter(item => cheese.test(item.name));
  return items.flatMap(({name, price}) => {
    const parts = name.split(', ');
    if (/наггет|комбо|баскет|бакет/iu.test(name) || !parts.some(p => /(?:^| )остр(?:ые|ый|ая)(?: |$)/iu.test(p))) return [];
    if (parts.some(p => cheese.test(p))) return [{name, price}];
    return sauces.map(s => ({name, price:price+s.price, extra:s.price}));
  }).sort((a,b) => a.price-b.price);
}
