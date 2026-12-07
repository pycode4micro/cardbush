import type { Root, RootContent } from 'mdast';

/** GFM can keep consuming body rows until a block boundary or the end of
 * the message. A single newline only finishes a row. */
export function remarkStreamingTables() {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    if (/\n[ \t]*\r?\n[ \t]*$/.test(source)) return;
    let children: RootContent[] = tree.children;
    let last = children.at(-1);
    while (last?.type === 'blockquote' || last?.type === 'list' || last?.type === 'listItem') {
      children = last.children;
      last = children.at(-1);
    }
    if (!last) return;
    if (last.type !== 'table') {
      // An explicitly piped header can arrive before its separator. Keep
      // code and ordinary paragraphs in the parser's normal rendering path.
      if (last.type !== 'paragraph' || last.position?.start.offset === undefined) return;
      const tail = source.slice(last.position.start.offset).trimEnd();
      if (!/^\|[^\n]*(?:\n[\t |:\-]*)?$/.test(tail)) return;
    }
    children[children.length - 1] = {
      type: 'table', children: [], data: { hProperties: { 'data-rich-incomplete': true } },
    };
  };
}
