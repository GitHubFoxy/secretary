// Treat every byte of the VM's output as untrusted. Construct nodes without parsing markup.
const htmlTags = new Set('div header footer nav time main section article aside h1 h2 h3 h4 p small strong em b i span br hr pre code ul ol li table thead tbody tr th td label input button select option textarea output progress meter details summary style'.split(' '));
const svgTags = new Set('svg g line circle ellipse rect text tspan path polygon polyline'.split(' '));
const attributes = new Set('class style title role aria-label aria-hidden placeholder value min max step disabled selected checked rows cols colspan rowspan open width height viewBox viewbox x y x1 y1 x2 y2 cx cy rx ry r points d fill stroke stroke-width stroke-linecap text-anchor font-size font-weight transform opacity'.split(' '));
const inputTypes = new Set(['number','range','text','checkbox','color','date','time']);

export function paint(doc,tree) {
  let count = 0;
  function build(node,depth) {
    if (++count > 3000 || depth > 50) throw Error();
    if (typeof node === 'string') return doc.createTextNode(node);
    if (!Array.isArray(node)) return doc.createTextNode('');
    const [tag,id,attrs,children] = node;
    if (!Number.isSafeInteger(id) || !(htmlTags.has(tag) || svgTags.has(tag))) return doc.createTextNode('');
    const el = svgTags.has(tag) ? doc.createElementNS('http://www.w3.org/2000/svg',tag) : doc.createElement(tag);
    el.dataset.node = id;
    for (const [name,value] of attrs) {
      if (typeof value !== 'string') continue;
      if (attributes.has(name) || (name === 'type' && tag === 'input' && inputTypes.has(value)))
        el.setAttribute(name === 'viewbox' ? 'viewBox' : name,value);
    }
    if (tag === 'style') el.textContent = children.filter(x=>typeof x==='string').join('');
    else for (const child of children) el.append(build(child,depth+1));
    return el;
  }
  const elements = tree.map(n=>build(n,0));
  const active = doc.activeElement;
  // Keep the native control alive during dragging, typing and IME composition.
  function patch(parent, fresh) {
    for (const [i,next] of fresh.entries()) {
      const old = parent.childNodes[i];
      if (!old) parent.append(next);
      else if (old.nodeType === 1 && old.localName === next.localName && old.dataset.node === next.dataset.node) {
        for (const attr of [...old.attributes]) if (!next.hasAttribute(attr.name)) old.removeAttribute(attr.name);
        for (const attr of next.attributes) if (old.getAttribute(attr.name)!==attr.value) old.setAttribute(attr.name,attr.value);
        if (old !== active && ['input','textarea','select'].includes(old.localName)) old.value = next.value;
        patch(old,[...next.childNodes]);
      } else if (!old.isEqualNode(next)) old.replaceWith(next);
    }
    while (parent.childNodes.length>fresh.length) parent.lastChild.remove();
  }
  patch(doc.body,elements);
}

// Keep a lost acknowledgement retryable after a reload without persisting the answer.
export async function submitAnswer(host, session, cursor, text, submit, storage=sessionStorage) {
  const input = JSON.stringify([host,session,cursor,text]);
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(input));
  const pending = 'visual-pending:'+Array.from(new Uint8Array(digest)).join('-');
  const id = storage.getItem(pending) || crypto.randomUUID();
  storage.setItem(pending,id);
  if (!await submit(id)) throw Error('Нет подтверждения');
  storage.removeItem(pending);
}
