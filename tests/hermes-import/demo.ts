import { FixtureImport, maxBytes } from './import';

const args = process.argv.slice(2);
const approve = args[0] === '--approve';
const selected = args.slice(approve ? 2 : 0);
const fixture = Bun.file(new URL('synthetic.json', import.meta.url));
if (fixture.size > maxBytes) throw new Error('Превышен размер пакета');
const raw = new TextDecoder('utf-8', {fatal:true}).decode(await fixture.arrayBuffer());
const sandbox = new FixtureImport();
try {
  const preview = sandbox.preview(raw, selected);
  console.log(JSON.stringify(preview, null, 2));
  if (approve) {
    const result = sandbox.apply(raw, selected, args[1]);
    console.log(JSON.stringify(result));
    if (result.batch) console.log('Удалено при откате:', sandbox.rollback(result.batch));
  }
} finally {
  sandbox.db.close();
}
