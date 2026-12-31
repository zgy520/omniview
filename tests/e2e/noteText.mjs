/** Reads and writes notes the way they are stored (ADR-028). */

const inline = (node) => (node.type === 'text' ? node.text : node.type === 'hardBreak' ? '\n' : (node.content ?? []).map(inline).join(''));
const lines = (node, indent = '') => {
  const { type, attrs = {}, content = [] } = node;
  if (type === 'bulletList' || type === 'orderedList') {
    return content.flatMap(({ content: [first, ...below] }, i) => [
      indent + (type === 'orderedList' ? `${(attrs.start ?? 1) + i}. ` : '- ') + inline(first),
      ...below.flatMap((list) => lines(list, indent + '    ')),
    ]);
  }
  if (type === 'todo') return [`- [${attrs.checked ? 'x' : ' '}] ${inline(node)}`];
  if (type === 'codeBlock') return ['```', inline(node), '```'];
  return [inline(node)];
};

/** The text of a stored note, with list markers, check boxes and code fences. */
export const noteText = (payloadJson) => {
  const { doc, text } = JSON.parse(payloadJson);
  return doc ? doc.content.flatMap((node) => lines(node)).join('\n') : text;
};

/** Runs of text with their formats, for example `[['a', 'bold'], ['b', '']]`. */
export const noteRuns = (payloadJson) => JSON.parse(payloadJson).doc.content.flatMap(function runs(node) {
  if (node.type === 'text') return [[node.text, (node.marks ?? []).map((m) => m.attrs?.href ?? m.attrs?.value ?? m.type).sort().join()]];
  return (node.content ?? []).flatMap(runs);
});

export const noteOf = (...content) => JSON.stringify({ doc: { type: 'doc', content }, bg: 'default' });
export const line = (...parts) => ({
  type: 'paragraph',
  content: parts.map((part) => (typeof part === 'string' ? { type: 'text', text: part } : part)),
});
export const marked = (text, type, attrs) => ({ type: 'text', text, marks: [attrs ? { type, attrs } : { type }] });
