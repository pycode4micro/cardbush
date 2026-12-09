import { fromMarkdown } from 'mdast-util-from-markdown';
import { isAssistantPageMessage, type ConversationEntry } from '@cardbush/bush-protocol';

/** Only an explicitly formatted leading link binds a final text reply to a message.
 * The host resolves the target against the assignment, never against a global message lookup. */
export function assistantReplyReference(text: string, origins: ConversationEntry[]): Pick<ConversationEntry, 'content' | 'replyTo'> {
  const plain = { content: text };
  if (!text.startsWith('[')) return plain;
  const newline = text.indexOf('\n');
  const first = newline < 0 ? text : text.slice(0, newline);
  const scheme = 'cardbush-message:';
  if (first.length > 8192 || !first.includes(scheme)) return plain;
  const [block] = fromMarkdown(first).children;
  if (block?.type !== 'paragraph' || block.children.length !== 1) return plain;
  const [link] = block.children;
  if (link.type !== 'link' || !link.url.startsWith(scheme)) return plain;
  const body = newline < 0 ? '' : text.slice(newline).trim();
  const label = link.children.flatMap(node => node.type === 'text' ? [node.value] : []).join('').trim();
  const content = body || label || text;
  if (!label || label.length > 4000 || link.children.some(node => node.type !== 'text')) return { content };
  let messageId: string;
  try { messageId = decodeURIComponent(link.url.slice(scheme.length)); } catch { return { content }; }
  const source = origins.find(entry => entry.id === messageId && entry.role === 'user' && isAssistantPageMessage(entry) &&
    (entry.source === 'text' || entry.source === 'voice'));
  if (!source) return { content };
  return { content, replyTo: { messageId, ...(source.content.includes(label) ? { excerpt: label } : { paraphrase: label }) } };
}
