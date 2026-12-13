/**
 * Small helpers to build page elements. Texts are always set as text, never as HTML: log
 * entries contain whatever users typed.
 */

/** element('td', { class: 'num' }, '12') → <td class="num">12</td> */
export function element(tag, attributes = {}, ...children) {
  return build(document.createElement(tag), attributes, children);
}

/** The same for elements inside an <svg>. */
export function svgElement(tag, attributes = {}, ...children) {
  return build(document.createElementNS('http://www.w3.org/2000/svg', tag), attributes, children);
}

/** An attribute with a function is an event listener: { click: () => … } */
function build(node, attributes, children) {
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === false) continue;
    if (typeof value === 'function') node.addEventListener(name, value);
    else node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.filter(Boolean));
  return node;
}

/** columns: [{ title, number?: true, cell: (row) => text or element }] */
export function table(columns, rows) {
  const headers = columns.map(({ title, number }) =>
    element('th', { class: number && 'num' }, title),
  );
  const toRow = (row) =>
    element(
      'tr',
      {},
      ...columns.map(({ number, cell }) =>
        element('td', { class: number ? 'num' : 'break' }, cell(row)),
      ),
    );
  return element(
    'table',
    {},
    element('thead', {}, element('tr', {}, ...headers)),
    element('tbody', {}, ...rows.map(toRow)),
  );
}

/** 1284 → "1,284", 12900 → "12.9K" */
export function formatCount(value) {
  const compact = value >= 10_000;
  return value.toLocaleString(
    'en',
    compact ? { notation: 'compact', maximumFractionDigits: 1 } : {},
  );
}

/** Milliseconds → "85 ms" or "1.4 s" */
export function formatDuration(ms) {
  if (ms === null || ms === undefined) return '–';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toLocaleString('en', { maximumFractionDigits: 1 })} s`;
}
