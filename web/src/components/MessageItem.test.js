import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

test('медиа без второй карточки и просмотр Markdown с отдельным скачиванием', async () => {
  const vite = await createServer({
    root: new URL('../../', import.meta.url).pathname,
    server: {middlewareMode:true, hmr:false, watch:null},
    optimizeDeps: {noDiscovery:true},
    logLevel: 'error',
  });
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  try {
    // DOMPurify требует window при загрузке Markdown внутри MessageItem.
    globalThis.window ??= new JSDOM().window;
    globalThis.document ??= globalThis.window.document;
    const {default: Component} = await vite.ssrLoadModule('/src/components/MessageItem.svelte');
    const {render} = await vite.ssrLoadModule('svelte/server');
    const context = new Map([['downloads', {legacy:true, subscribe(run) {run([]);return () => {};}}]]);
    const attachment = file => {
      const props = {message:{kind:'agent', text:'Привет', images:[], files:[file]}};
      return JSDOM.fragment(render(Component, {props, context}).body);
    };
    for (const [type, tag] of [['video/mp4','video'], ['audio/mpeg','audio'], ['image/png','img']]) {
      const file = {type, id:crypto.randomUUID(), name:'test.' + type.split('/')[1], size:42};
      const root = attachment(file);
      expect(root.querySelectorAll(tag)).toHaveLength(1);
      expect(root.querySelectorAll('a[download]')).toHaveLength(1);
      expect(root.querySelector('a[download]').textContent).not.toContain(file.name);
      expect(root.querySelector('a[download]').href).toBe('/files/' + file.id + '/' + file.name + '?download');
    }

    const file = {type:'text/markdown', id:crypto.randomUUID(), name:'План.MD', size:42};
    const root = attachment(file);
    expect(root.querySelector('button').textContent).toContain('Открыть Markdown');
    expect(root.querySelector('a[download]').getAttribute('download')).toBe(file.name);
    expect(root.querySelector('iframe')).toBeNull();
  } finally {
    if (!previousWindow) delete globalThis.window;
    if (!previousDocument) delete globalThis.document;
    await vite.close();
  }
});
