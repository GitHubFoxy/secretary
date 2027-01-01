import variant from '@jitl/quickjs-singlefile-browser-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import dom from 'linkedom/worker?raw';

// Only strings cross the VM boundary. No native handles, callbacks or browser globals.
const runtime = newQuickJSWASMModuleFromVariant(variant);
let vm, deadline;
function evaluate(code, module = false) {
  deadline = performance.now() + 700;
  const result = vm.evalCode(code,'visual.js',{type:module ? 'module' : 'global'});
  if (result.error) {
    result.error.dispose();
    throw Error('Ошибка сценария');
  }
  return result.value.consume(value => vm.typeof(value) === 'string' ? vm.getString(value) : '');
}

// Linkedom uses these globals when loading its HTML entities and CSS formatter.
const bootstrap = `
globalThis.window = globalThis;
globalThis.document = parseHTML('<html><body></body></html>').document;
globalThis.start = html => {
  document.body.innerHTML = html;
  const scripts = [...document.querySelectorAll('script')];
  for (const script of scripts) script.remove();
  let proposal = '', next = 0;
  const ids = new WeakMap(), nodes = new Map();
  globalThis.secretary = {answer(text) { proposal = String(text).trim().slice(0,2000); }};
  function snapshot(el) {
    if (el.nodeType === 3) return el.data;
    if (el.nodeType !== 1) return null;
    if (!ids.has(el)) ids.set(el,++next);
    const id = ids.get(el);
    nodes.set(id,el);
    return [el.localName,id,[...el.attributes].map(a=>[a.name,a.value]),[...el.childNodes].map(snapshot)];
  }
  globalThis.render = event => {
    if (event) {
      const el = nodes.get(event.id);
      if (el) {
        if (event.value !== undefined) el.value = event.value;
        if (event.checked !== undefined) el.checked = event.checked;
        const e = new GlobalEvent(event.type,{bubbles:true,cancelable:true});
        el.dispatchEvent(e);
        const handler = el.getAttribute('on'+event.type);
        if (handler) Function('event',handler).call(el,e);
      }
    }
    nodes.clear();
    return JSON.stringify({tree:[...document.body.childNodes].map(snapshot),proposal});
  };
  for (const script of scripts) (0,eval)(script.textContent);
};
`;

self.onmessage = async ({data}) => {
  try {
    if (typeof data === 'string') {
      vm = (await runtime).newContext();
      vm.runtime.setMemoryLimit(24*1024*1024);
      vm.runtime.setMaxStackSize(512*1024);
      evaluate(`globalThis.atob = text => {
        let bits = 0, acc = 0, result = '';
        for (const char of text) {
          const index = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(char);
          if (index < 0) continue;
          acc = (acc << 6) | index;
          bits += 6;
          if (bits >= 8) result += String.fromCharCode((acc >> (bits -= 8)) & 255);
        }
        return result;
      }`);
      evaluate("const Intl={NumberFormat:class{format(x){return String(+x.toFixed(6))}}};"+dom+'\n'+bootstrap,true);
      // The bundled DOM can take longer on WebView. Apply the script budget before any widget input.
      vm.runtime.setInterruptHandler(()=>performance.now()>deadline);
      evaluate('start('+JSON.stringify(data)+')');
      data = null;
    }
    const result = evaluate('render('+JSON.stringify(data)+')');
    if (!result || result.length > 200000) throw Error();
    self.postMessage(JSON.parse(result));
  } catch {
    self.postMessage(null);
    self.close();
  }
};
