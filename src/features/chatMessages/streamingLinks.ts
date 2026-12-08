import type { Nodes, Root } from 'mdast';
import type { Processor } from 'unified';

/** An incomplete inline link is parsed as prose, sometimes with an autolink
 * inside its destination. Hold that suffix until Markdown knows its identity. */
export function remarkStreamingLinks(this: Processor) {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    const lineStart = source.lastIndexOf('\n') + 1;
    const line = source.slice(lineStart);
    if (!line.includes('[')) return;
    let block: Nodes | undefined = tree;
    while (block && block.type !== 'paragraph' && block.type !== 'heading') {
      block = 'children' in block ? block.children.at(-1) : undefined;
    }
    if (!block?.children.some(child => child.type === 'text' && child.value.includes('[')
      && (child.position?.end.offset ?? 0) > lineStart)) return;

    // Let the same Markdown parser verify the candidate, including escapes,
    // nested labels, literal brackets and code. The completion never reaches UI.
    const completions = [line.endsWith(']') ? '(.)' : '](.)'];
    const destination = line.lastIndexOf('](');
    if (destination >= 0) {
      const tail = line.slice(destination + 2);
      let depth = 1;
      for (let i = 0; i < tail.length && depth; i++) {
        if (tail[i] === '\\') i++;
        else if (tail[i] === '(') depth++;
        else if (tail[i] === ')') depth--;
      }
      if (tail.startsWith('<') && !tail.includes('>')) completions.unshift('>)');
      else if (depth) completions.unshift(')'.repeat(Math.min(depth, 32)));
    }
    for (const ending of completions) {
      let tail: Nodes | undefined = this.parse(line + ending) as Root;
      while (tail && tail.type !== 'link' && tail.type !== 'image') {
        tail = 'children' in tail ? tail.children.at(-1) : undefined;
      }
      const start = tail?.position?.start.offset;
      if (start === undefined || start >= line.length || (tail?.position?.end.offset ?? 0) <= line.length) continue;
      // GFM can also autolink a URL inside an unfinished destination.
      if (line[start] !== '[' && !line.startsWith('![', start)) continue;
      file.value = source.slice(0, lineStart + start);
      return this.parse(String(file.value));
    }
  };
}
