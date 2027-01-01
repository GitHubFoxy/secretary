// Run on a blank Vite page at 320, 360, 412 and 1280 CSS pixels.
import { run } from './procedures.js';

export async function checkLayout(long, diff) {
  const name = 'подготовь письмо';
  const suffix = long ? ' дополнительное пояснение'.repeat(7) : '';
  const version = (id, rule) => ({
    id, at: 1700000000000, automatic: true, ownerOnly: true, hash: '0123456789abcdef'.repeat(4),
    files: { 'SKILL.md': 'name: managed-d5e207c9acc5f172\ndescription: ' + name + '\nПорядок: ' + rule + suffix },
  });
  const first = version(1, 'Начни с просьбы и объясни причину');
  const second = version(2, 'Сначала обозначь цель затем предложи срок');
  const skill = {
    kind: name, active: 1, uses: 2, signals: 0,
    versions: diff ? [first] : [first, second],
    pending: diff ? { ...second, examples: [21, 30], source: 'Исправь' } : undefined,
  };
  run(async () => ({
    scope: 'test', projects: [], facts: [],
    evolution: { enabled: true, available: true, ownerOnly: true, skills: [skill] },
  }));
  await new Promise(requestAnimationFrame);
  const section = document.querySelector('fieldset section');
  const card = section.closest('details');
  card.open = true;
  const target = diff ? section.querySelector('strong').parentElement : section.querySelector('details:last-of-type');
  if (diff) {
    for (const sign of ['+', '−'])
      if (![...target.querySelectorAll('p')].some(p => p.textContent.startsWith(sign))) throw Error('Missing diff line');
  } else {
    target.open = true;
    if (!target.textContent.includes(first.hash)) throw Error('Missing version hash');
  }
  await document.fonts.ready;
  target.scrollIntoView({ block: 'center', inline: 'center' });
  const bounds = card.getBoundingClientRect();
  const issues = [];
  for (const el of [card, ...card.querySelectorAll('*')]) {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    if (el.scrollWidth > el.clientWidth + 1 || rect.left < bounds.left - 1 || rect.right > bounds.right + 1)
      issues.push(el.tagName + ' ' + el.clientWidth + '/' + el.scrollWidth);
  }
  for (let el = card.parentElement; el; el = el.parentElement)
    if (el.scrollLeft || el.scrollWidth > el.clientWidth + 1) issues.push('ancestor ' + el.tagName + ' ' + el.scrollLeft);
  if (issues.length) throw Error(issues.join(', '));
}
