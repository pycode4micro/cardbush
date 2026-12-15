import type { ConversationSummary } from '../../types';

// The sidebar and desktop share the same immutable snapshot. Legacy sidebar
// preferences have no effect on visibility or the Runtime retention policy.
const recentLists = new WeakMap<ConversationSummary[], ConversationSummary[]>();

export function recentVisibleConversations(items: ConversationSummary[]) {
  const previous = recentLists.get(items);
  if (previous) return previous;
  const list = items.filter(item => !item.metadata?.hidden)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  recentLists.set(items, list);
  return list;
}
