/** Explicit, portable Markdown references shared by the composer and tool receipts. No ambient context. */
export type BrowserPromptReference = { kind: 'browser'; tabId: string; pageId?: string; url: string; title: string };
export type TurnPromptReference = { kind: 'user-turn'; sessionId: string; turnId: string; messageId: string; title: string };
export type ConversationExtractReference = { kind: 'conversation-extract'; id: string; title: string };
export type SshPromptReference = { kind: 'ssh'; connectionId: string; path: string; title: string };
export type TeamPromptReference = { kind: 'team'; id: string; title: string };
export type AgentPromptReference = { kind: 'agent'; id: string; title: string };
export type ApplicationPromptReference = { kind: 'application'; id: string; title: string; applicationKind: 'builtin' | 'plugin' | 'external' | 'local' | 'web'; target: string; componentId?: string };
export type PromptReference = BrowserPromptReference | TurnPromptReference | ConversationExtractReference | SshPromptReference | ApplicationPromptReference | TeamPromptReference | AgentPromptReference;

export function promptReferenceHref(reference: PromptReference): string {
  const { kind, ...fields } = reference;
  return `cardbush-reference://${kind}?${new URLSearchParams(Object.entries(fields).filter((entry): entry is [string, string] => typeof entry[1] === 'string')).toString()}`;
}

export function promptReferenceMarkdown(reference: PromptReference): string {
  const definition = reference.kind === 'team' || reference.kind === 'agent';
  // Registered names are data even inside Markdown tables, links and inline code.
  const escape = definition ? /([\\\[\]`*_~|<>!&$])/g : /([\\\[\]])/g;
  const title = reference.title.replace(/[\r\n]+/g, ' ').replace(escape, '\\$1');
  return `[@${title}](${promptReferenceHref(reference)})`;
}

/** Serialize only public identity. Never spread a registration or its system prompt into the URL. */
export function definitionReferenceMarkdown(kind: 'team' | 'agent', { id, name }: { id: string; name: string }): string {
  const title = name.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').trim() || id;
  return promptReferenceMarkdown({ kind, id, title });
}
