import { shouldUsePlainTextPreview } from '../../shared/textPreview';

const textFieldReceipt = /^(\{[^\r\n]*\})\r?\n\r?\n\[(\w+)\]\r?\n/;
const markdownPath = /\.(?:md|markdown)$/i;
const frontmatter = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const markdownBlock = /^ {0,3}(?:#{1,6}[ \t]|(?:`{3,}|~{3,})|(?:[-+*>]|\d+[.)])[ \t]|\|[^\r\n]+\|[ \t]*$)/m;
const markdownInline = /(?:`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]+\]\([^)\n]+\))/;

/** A read_file receipt includes a JSON header ahead of its document content. */
export function toolResultMarkdown(text: string): string | undefined {
  let source = text.replace(/^\uFEFF/, '');
  const receipt = textFieldReceipt.exec(source);
  if (receipt) {
    if (receipt[2] !== 'content') return;
    try {
      const metadata = JSON.parse(receipt[1]) as { path?: unknown };
      if (typeof metadata.path !== 'string' || !markdownPath.test(metadata.path)) return;
    } catch { return; }
    source = source.slice(receipt[0].length).replace(/^\uFEFF/, '');
  } else if (source.trimStart().startsWith('{') || !(markdownBlock.test(source) || markdownInline.test(source))) {
    return;
  } else if (source.trimStart().startsWith('[')) {
    try { if (Array.isArray(JSON.parse(source))) return; } catch { /* A Markdown link may start the text. */ }
  }
  if (shouldUsePlainTextPreview(source)) return;
  const markdown = source.replace(frontmatter, '');
  return markdown.trim() ? markdown : undefined;
}
