type MarkdownNode = {
  type: string;
  identifier?: string;
  value?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { originalLiteral?: string; hName?: string; hProperties?: Record<string, number> };
};

// Position offsets refer to raw Markdown. If the parser decoded escapes, match
// occurrences in order so an escaped example cannot hide a real marker next to it.
function withoutMissingFootnotes(value: string, literal: string) {
  const marker = /\[\^[\p{L}\p{N}_][\p{L}\p{N}_.-]*\](?![:(])/gu;
  const raw = [...literal.matchAll(marker)];
  if (!raw.length || (literal !== value && raw.length !== value.match(marker)?.length)) return value;
  let index = 0;
  return value.replace(marker, token => {
    const match = raw[index++]!;
    const before = literal[match.index - 1];
    return match[0] === token && before !== '\\' && before !== '!' ? '' : token;
  });
}

/** Render assistant footnotes beside the claim, keeping their Markdown content. */
export function remarkMarkdownSourceFootnotes({ streaming = false }: { streaming?: boolean } = {}) {
  return (tree: MarkdownNode, file: { value: unknown }) => {
    const source = String(file.value);
    if (!source.includes('[^')) return;
    const definitions = new Map<string, MarkdownNode>();
    for (const node of tree.children ?? []) {
      if (node.type === 'footnoteDefinition' && node.identifier && !definitions.has(node.identifier)) {
        definitions.set(node.identifier, node);
      }
    }
    if (streaming && !definitions.size) return;

    const numbers = new Map<string, number>();
    const visit = (node: MarkdownNode, inLink = false) => {
      if (node.type === 'footnoteDefinition' || !node.children) return;
      const linked = inLink || node.type === 'link' || node.type === 'linkReference';
      node.children = node.children.map(child => {
        // GFM resolves defined references into nodes. Only unmatched markers
        // remain in prose. Preserve escapes, entities and unfinished replies.
        if (!streaming && !linked && child.type === 'text' && child.value?.includes('[^')) {
          const start = child.position?.start.offset, end = child.position?.end.offset;
          const literal = child.data?.originalLiteral ?? (start !== undefined && end !== undefined ? source.slice(start, end) : undefined);
          if (literal !== undefined) child.value = withoutMissingFootnotes(child.value, literal);
          return child;
        }
        const identifier = child.type === 'footnoteReference' ? child.identifier : undefined;
        const definition = identifier ? definitions.get(identifier) : undefined;
        if (!identifier || !definition?.children?.length) { visit(child, linked); return child; }
        const number = numbers.get(identifier) ?? numbers.size + 1;
        numbers.set(identifier, number);
        return { type: 'sourceFootnote', children: structuredClone(definition.children),
          data: { hName: 'span', hProperties: { 'data-source-footnote': number } } };
      });
    };
    visit(tree);
    tree.children = tree.children?.filter(node => node.type !== 'footnoteDefinition' || !node.identifier || !numbers.has(node.identifier));
  };
}
