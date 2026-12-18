import { uiText } from '../../i18n';
import type { ShadowConversationContext } from '../../ShadowWindow';
import type { AppLanguage } from '../../types';
import type { WorkSummaryInspectorDetail } from '../subagents/subagentObservabilityEvents';
import type { InspectorOpenDetail } from './inspectorEvents';

// A start-page tool keeps the physical tab ID (and its tile/lock). pageId is
// the destination's ordinary lookup ID for later opens from the conversation.
export type InspectorResourceTab = {
  id: string; pageId?: string; kind: 'resource'; detail: InspectorOpenDetail;
  /** Only the unused start page created by opening an empty side pane. */
  defaultStart?: boolean;
  backToStart?: InspectorOpenDetail; forwardPage?: InspectorResourceTab | InspectorHistoryTab;
};
export type InspectorReviewTab = {
  id: string; kind: 'review'; conversationId: string; initialFilePath: string; title: string;
  selectionRequestId?: string;
};
export type InspectorShadowTab = {
  id: string; kind: 'shadow'; context: ShadowConversationContext; title: string;
};
export type InspectorHistoryTab = {
  id: string; pageId?: string; kind: 'history'; detail: Extract<WorkSummaryInspectorDetail, { kind: 'turn-history' }>; title: string;
  backToStart?: InspectorOpenDetail;
};
export type InspectorSubagentTab = {
  id: string; kind: 'subagent'; detail: Extract<WorkSummaryInspectorDetail, { kind: 'subagent-task' }>; title: string;
};
export type InspectorTeamRunTab = {
  id: string; kind: 'team-run'; detail: Extract<WorkSummaryInspectorDetail, { kind: 'team-run' }>; title: string;
};
export type InspectorDefinitionTab = {
  id: string; kind: 'agent-definition'; detail: Extract<WorkSummaryInspectorDetail, { kind: 'agent-definition' }>; title: string;
};
export type InspectorConversationTab = { id: string; kind: 'conversation'; title: string };
export type InspectorTab = InspectorResourceTab | InspectorReviewTab | InspectorShadowTab
  | InspectorHistoryTab | InspectorSubagentTab | InspectorTeamRunTab | InspectorDefinitionTab | InspectorConversationTab | { id: string; kind: 'widgets' };

/** Tabs with their own conversation never route input to the covered parent. */
export function inspectorTabOwnsComposer(tab: InspectorTab | null) {
  return tab?.kind === 'subagent' || tab?.kind === 'conversation' || tab?.kind === 'shadow';
}

export function workSummaryInspectorTab(detail: WorkSummaryInspectorDetail, language: AppLanguage): InspectorHistoryTab | InspectorSubagentTab | InspectorTeamRunTab | InspectorDefinitionTab {
  if (detail.kind === 'team-run') return {
    id: 'team-run:' + JSON.stringify([detail.sessionId, detail.runId]), kind: 'team-run', detail, title: detail.title,
  };
  if (detail.kind === 'agent-definition') return {
    id: `definition:${detail.sessionId}:${detail.entity}:${detail.entityId}`, kind: 'agent-definition', detail,
    title: detail.title || detail.entityId,
  };
  if (detail.kind === 'turn-history') {
    return {
      id: `history:${detail.sessionId}`, kind: 'history', detail,
      title: uiText(language)('browserMenu.history'),
    };
  }
  return {
    id: `subagent:${detail.sessionId}:${detail.task.remote?.connectionId ?? ''}:${detail.task.childSessionId || detail.task.taskId || detail.task.toolCallId || detail.task.childTurnId}`,
    kind: 'subagent', detail,
    title: detail.title || (uiText(language)('inspectorTabs.subagentTask')),
  };
}

export interface InspectorTabsState { tabs: InspectorTab[]; activeId: string }
export type InspectorTabsAction =
  | { type: 'open'; tab: InspectorTab; activate?: boolean }
  | { type: 'activate'; id: string }
  | { type: 'close'; ids: ReadonlySet<string> };

// Every inspector page participates in the same selection and close lifecycle.
// Keep the active ID and collection atomic, including batched open/close actions.
export function inspectorTabsReducer(state: InspectorTabsState, action: InspectorTabsAction): InspectorTabsState {
  if (action.type === 'activate') {
    return state.tabs.some(tab => tab.id === action.id) ? { ...state, activeId: action.id } : state;
  }
  if (action.type === 'open') {
    const next = action.tab;
    const direct = state.tabs.findIndex(tab => tab.id === next.id);
    const index = direct >= 0 ? direct : state.tabs.findIndex(tab => ('pageId' in tab && tab.pageId === next.id) || (
      tab.kind === 'subagent' && next.kind === 'subagent' && tab.detail.sessionId === next.detail.sessionId &&
      tab.detail.task.remote?.connectionId === next.detail.task.remote?.connectionId &&
      (['childSessionId', 'taskId', 'toolCallId', 'childTurnId'] as const).some(key =>
        Boolean(tab.detail.task[key]) && tab.detail.task[key] === next.detail.task[key])
    ));
    if (index < 0) return { tabs: [...state.tabs, action.tab], activeId: action.activate === false ? state.activeId : action.tab.id };
    const previous = state.tabs[index];
    const tab = { ...next, id: previous.id, ...('pageId' in previous ? { pageId: previous.pageId, backToStart: previous.backToStart } : {}) };
    if (previous.kind === 'resource' && tab.kind === 'resource') {
      if (previous.forwardPage && previous.detail.target === tab.detail.target) tab.forwardPage = previous.forwardPage;
      tab.detail = { ...previous.detail, ...tab.detail, title: tab.detail.title || previous.detail.title };
    }
    const tabs = [...state.tabs];
    tabs[index] = tab;
    return { tabs, activeId: action.activate === false ? state.activeId : tab.id };
  }
  const tabs = state.tabs.filter(tab => !action.ids.has(tab.id));
  if (tabs.length === state.tabs.length) return state;
  const index = state.tabs.findIndex(tab => tab.id === state.activeId);
  return {
    tabs,
    activeId: action.ids.has(state.activeId)
      ? tabs[Math.min(Math.max(index, 0), tabs.length - 1)]?.id ?? ''
      : state.activeId,
  };
}
