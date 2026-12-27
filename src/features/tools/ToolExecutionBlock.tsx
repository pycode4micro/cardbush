import { uiText } from '../../i18n';
import {
  ChevronDown,
  Copy,
  LoaderCircle,
  Network,
  Play,
  RefreshCw,
  WrapText,
} from 'lucide-react';
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useId,
  useState,
  useRef,
  type RefObject,
} from 'react';

import {
  dispatchSubagent,
  fetchRuntimeTurnToolExecutionDetails,
  type SubagentDispatchResult,
} from '../../backend/api';
import { WorkspaceRevertAvailability } from './workspaceRevertAvailability';
import { ConversationHostContext } from '../conversationHost';
import { TerminalTaskStatus } from './TerminalTaskStatus';
import { terminalReceipt } from '../../backend/toolResultOutput';
import { formatLogPreview } from '../../shared/textPreview';
import type { AppLanguage, ChatMessage, ChatToolExecution } from '../../types';
import { copyText } from '../messageFeedback';
import { preserveScrollPositionForToggle } from '../preserveScrollPosition';
import { PlanningAssessmentNotice, planningAssessmentFromExecution } from './PlanningAssessmentNotice';
import { SubagentAuditSignalsPanel, subagentAuditSignalsFromExecution } from './SubagentAuditSignalsPanel';
import { SubagentChildTools, subagentChildToolExecutions } from './SubagentChildTools';
import { ToolChangeBlock } from './ToolChangeBlock';
import { ToolHookDecisionNotice, toolHookDecisionFromExecution } from './ToolHookDecisionNotice';
import { RuntimeProfileBadge, WorkerProfileBadge, runtimeProfileInfoFromExecution } from './ToolProfileBadges';
import {
  displayToolName,
  isDisplayTitleCallFailure,
  isToolRunning,
  isToolRunningInContext,
  toolActionTitle,
  toolActivityStatus,
  toolTerminalOutcome,
} from './toolExecutionState';
import { batchStepsLabel, executionBranches, ToolExecutionTree, type ToolRowKind } from './ToolExecutionTree';
import { useToolActivity } from './useToolActivity';
import { ToolExecutionDetails } from './ToolExecutionDetails';
import {
  defaultToolExecutionExpanded,
  readToolExecutionDisclosure,
  toolExecutionDisclosureId,
  writeToolExecutionDisclosure,
} from './toolExecutionDisclosure';
import { toolChangeReportFromExecutions, type ConversationChangeReport } from './toolChangeReports';
import { asRecord } from './toolPayload';
import { ToolImageArtifactViewer } from './ToolImageArtifactViewer';
import { ToolLogo } from './ToolLogo';
import { isContextCompactionPresentationExecution } from '../../backend/contextCompactionPresentation';

type ToolExecutionBlockProps = {
  executions: ChatToolExecution[];
  language: AppLanguage;
  message: ChatMessage;
  active: boolean;
  historyLabel?: boolean;
  /** The containing transcript already provides the disclosure control. */
  embedded?: boolean;
  showImagePreviews?: boolean;
  onRevertChangeReport: (
    report: ConversationChangeReport,
    message: ChatMessage,
  ) => Promise<void>;
};

export function ToolExecutionBlock(props: ToolExecutionBlockProps) {
  const host = useContext(ConversationHostContext);
  const disclosureId = (host ? host.id + ':' : '') + toolExecutionDisclosureId(props.message, props.executions);
  // Reset selections before rendering a different conversation, even when
  // its call IDs match. An effect would run after the next detail request.
  return <ExecutionDisclosure key={disclosureId} disclosureId={disclosureId} {...props} />;
}

function ExecutionDisclosure({
  disclosureId,
  executions,
  language,
  message,
  active,
  historyLabel = !active,
  embedded = false,
  showImagePreviews = true,
  onRevertChangeReport,
}: ToolExecutionBlockProps & { disclosureId: string }) {
  const canRevertWorkspace = useContext(WorkspaceRevertAvailability);
  const host = useContext(ConversationHostContext);
  const storedDisclosure = () =>
    readToolExecutionDisclosure(browserStorage(), disclosureId);
  const [explicitlyExpanded, setExpanded] = useState(() =>
    defaultToolExecutionExpanded(active, storedDisclosure()),
  );
  const expanded = embedded || explicitlyExpanded;
  const [selectedExecutionId, setSelectedExecutionId] = useState<string | null>(null);
  const [requestedChanges, setRequestedChanges] = useState<Set<string>>(() => new Set());
  const [hydratedExecutions, setHydratedExecutions] = useState<
    Map<string, ChatToolExecution>
  >(() => new Map());
  const [detailRequest, setDetailRequest] = useState<{
    key: string; status: 'loading' | 'loaded' | 'failed';
  }>();
  const detailViewMountedRef = useRef(true);
  const detailRequestsInFlightRef = useRef(new Set<string>());
  useEffect(() => {
    detailViewMountedRef.current = true;
    return () => {
      detailViewMountedRef.current = false;
    };
  }, []);
  const blockRef = useRef<HTMLDivElement>(null);
  const renderedExecutions = useMemo(
    () => executions.map((execution) => {
      const detail = hasDeferredExecutionDetails(execution) && hydratedExecutions.get(execution.id);
      return detail ? { ...detail, ...execution, output: execution.output || detail.output,
        artifacts: detail.artifacts ?? execution.artifacts,
        metadata: { ...detail.metadata, ...execution.metadata,
          displayTitle: execution.metadata.displayTitle ?? detail.metadata.displayTitle,
          displayTitles: execution.metadata.displayTitles ?? detail.metadata.displayTitles,
          nativeResult: execution.metadata.nativeResult ?? detail.metadata.nativeResult,
          nativeResultDeferred: false,
          workspaceChangeDetailsDeferred: false,
          workspaceChanges: detail.metadata.workspaceChanges ?? execution.metadata.workspaceChanges,
          workspaceCheckpointCovered: execution.metadata.workspaceCheckpointCovered ?? detail.metadata.workspaceCheckpointCovered,
          revert_status: execution.metadata.revert_status ?? detail.metadata.revert_status,
      } } : execution;
    }),
    [executions, hydratedExecutions],
  );
  const running = renderedExecutions.some((execution) =>
    isToolRunningInContext(execution, active),
  );
  const activity = useToolActivity(renderedExecutions, running);
  const branches = useMemo(() => executionBranches(renderedExecutions), [renderedExecutions]);
  const changeReport = useMemo(
    () => toolChangeReportFromExecutions(renderedExecutions),
    [renderedExecutions],
  );
  const messageChangeReport: ConversationChangeReport | null = changeReport
    ? {
        ...changeReport,
        id: `${message.id}:${message.turnId ?? ''}`,
        messageId: message.id,
        executionIds: renderedExecutions.map(execution => execution.id),
        turnId: message.turnId,
        createdAt: message.createdAt,
      }
    : null;

  const detailsDeferred = renderedExecutions.some(row => row.metadata.workspaceChangeDetailsDeferred === true);
  const requestDeferredDetails = useCallback(() => {
    setRequestedChanges(new Set(renderedExecutions
      .filter(row => row.metadata.workspaceChangeDetailsDeferred === true)
      .map(row => row.id)));
  }, [renderedExecutions]);
  // One read returns the whole turn. Only an opened, unresolved row or an
  // explicitly requested diff may trigger it. Sibling arrivals are irrelevant.
  const requested = renderedExecutions.filter(row =>
    (row.id === selectedExecutionId && hasDeferredExecutionDetails(row)) ||
    (requestedChanges.has(row.id) && row.metadata.workspaceChangeDetailsDeferred === true));
  const deferredDetailSessionId = message.conversationId?.trim() ?? '';
  const deferredDetailTurnId = requested[0]?.turnId?.trim() || message.turnId?.trim() || '';
  const deferredDetailRequestKey = requested.length && deferredDetailSessionId && deferredDetailTurnId
    ? JSON.stringify([deferredDetailSessionId, deferredDetailTurnId, requested.map(row => row.id)]) : '';
  const deferredDetailStatus = detailRequest?.status === 'loading' || detailRequest?.key === deferredDetailRequestKey
    ? detailRequest.status : undefined;
  // The API returns every result in the turn, including other groups. Retain
  // only this group's missing details without subscribing to sibling changes.
  const missingDetailIds = useEffectEvent(() =>
    new Set(renderedExecutions.filter(hasDeferredExecutionDetails).map(row => row.id)));
  useEffect(() => {
    if (
      !expanded ||
      !deferredDetailRequestKey ||
      deferredDetailStatus ||
      detailRequestsInFlightRef.current.has(deferredDetailRequestKey)
    ) return;
    detailRequestsInFlightRef.current.add(deferredDetailRequestKey);
    setDetailRequest({ key: deferredDetailRequestKey, status: 'loading' });
    void (host ? host.toolDetails(deferredDetailSessionId, deferredDetailTurnId) : fetchRuntimeTurnToolExecutionDetails({
      sessionId: deferredDetailSessionId,
      turnId: deferredDetailTurnId,
    }))
      .then((details) => {
        if (!detailViewMountedRef.current) return;
        const missing = missingDetailIds();
        setHydratedExecutions(current => {
          const next = new Map(current);
          for (const detail of details) {
            if (detail.turnId && detail.turnId !== deferredDetailTurnId) continue;
            if (missing.has(detail.id) && !next.has(detail.id)) next.set(detail.id, detail);
          }
          return next;
        });
        setDetailRequest({ key: deferredDetailRequestKey, status: 'loaded' });
      })
      .catch(() => {
        if (detailViewMountedRef.current) setDetailRequest({ key: deferredDetailRequestKey, status: 'failed' });
      })
      .finally(() => {
        detailRequestsInFlightRef.current.delete(deferredDetailRequestKey);
      });
  }, [
    host,
    deferredDetailRequestKey,
    deferredDetailSessionId,
    deferredDetailStatus,
    deferredDetailTurnId,
    expanded,
  ]);
  const retryDeferredDetails = useCallback(() => setDetailRequest(undefined), []);

  const toggleExpanded = useCallback(() => {
    preserveScrollPositionForToggle(blockRef.current, () => {
      setExpanded((value) => {
        const next = !value;
        writeToolExecutionDisclosure(browserStorage(), disclosureId, next);
        return next;
      });
    });
  }, [disclosureId]);

  if (
    renderedExecutions.length > 0 &&
    renderedExecutions.every(isContextCompactionPresentationExecution)
  ) {
    return (
      <RuntimeContextCompactionBlock
        active={active}
        blockRef={blockRef}
        executions={renderedExecutions}
        expanded={explicitlyExpanded}
        language={language}
        onToggle={toggleExpanded}
      />
    );
  }

  const changes = messageChangeReport ? (
    <ToolChangeBlock
      identity={{ sessionId: message.conversationId ?? '', messageId: message.id, turnId: message.turnId }}
      report={messageChangeReport}
      running={running}
      language={language}
      toolName={executions.find((execution) =>
        ['write_file', 'edit_file'].includes(execution.name.trim().toLowerCase()),
      )?.name ?? executions[0]?.name ?? 'edit_file'}
      detailsDeferred={detailsDeferred}
      detailsStatus={deferredDetailStatus}
      onRequestDetails={requestDeferredDetails}
      onRetryDetails={retryDeferredDetails}
      onRevert={active || !canRevertWorkspace
        ? undefined
        : () => onRevertChangeReport(messageChangeReport, message)}
    />
  ) : null;

  const batch = activity && branches.find(branch => branch.root.name === 'exec' &&
    (branch.root === activity || branch.steps.includes(activity)));
  const mixedTree = branches.length > 1 && branches.some(branch => branch.steps.length);
  const logoExecution = batch?.root ?? activity;
  const runSummary = logoExecution
    ? toolActionTitle(logoExecution, language) : uiText(language)('toolExecutionBlock.activity');
  const t = uiText(language);
  const activityStatus = activity ? toolActivityStatus(activity, language, active) : '';
  const showStatus = active &&
    (activity?.state === 'awaiting_permission' || activity?.state === 'awaiting_solution');
  const note = batch?.steps.length && !(mixedTree && expanded) ? batchStepsLabel(batch, language) : '';
  const status = note ? t('toolExecutionBlock.stepStatus', { steps: note, status: activityStatus }) : activityStatus;
  const historySummary = historyLabel && !running
    ? uiText(language)('toolExecutionBlock.executionHistory', { runSummary, status })
    : `${runSummary} · ${status}`;

  return (
    <div
      ref={blockRef}
      className={`tool-execution-block ${expanded ? 'expanded' : ''} ${running ? 'running' : ''}`}
    >
      {!embedded && <button
        className="tool-execution-summary"
        type="button"
        aria-expanded={expanded}
        aria-label={historySummary}
        onClick={toggleExpanded}
      >
        <ToolLogo name={logoExecution?.name ?? ''} size={16} />
        <span className="tool-execution-caption">
          <span className="tool-execution-label">{runSummary}</span>
          {note && <span className="tool-batch-count">{note}</span>}
          {showStatus && <span className="tool-execution-status">{activityStatus}</span>}
        </span>
        <ChevronDown size={16} className={expanded ? 'expanded' : ''} />
      </button>}
      {expanded && (
        <ToolExecutionDetails count={renderedExecutions.length} selectedExecutionId={selectedExecutionId}>
          <ToolExecutionTree
            selectedExecutionId={selectedExecutionId}
            branches={branches}
            active={active}
            language={language}
            renderRow={(execution, kind) => (
              <ToolExecutionRow
                key={execution.id}
                execution={execution}
                kind={kind}
                expanded={selectedExecutionId === execution.id}
                onToggle={() => setSelectedExecutionId(current => current === execution.id ? null : execution.id)}
                detailsDeferred={hasDeferredExecutionDetails(execution)}
                detailsStatus={deferredDetailStatus}
                onRetryDetails={retryDeferredDetails}
                message={message}
                language={language}
                active={active}
                showImagePreviews={showImagePreviews}
              />
            )}
          />
          {changes}
        </ToolExecutionDetails>
      )}
    </div>
  );
}

function RuntimeContextCompactionBlock({
  active,
  blockRef,
  executions,
  expanded,
  language,
  onToggle,
}: {
  active: boolean;
  blockRef: RefObject<HTMLDivElement | null>;
  executions: ChatToolExecution[];
  expanded: boolean;
  language: AppLanguage;
  onToggle: () => void;
}) {
  const execution = executions.at(-1)!;
  const running = active && isToolRunning(execution);
  const failed = execution.state === 'failed';
  const cancelled = execution.state === 'cancelled' ||
    (!active && isToolRunning(execution));
  const label = running
    ? uiText(language)('toolExecutionBlock.compactingContext')
    : failed
      ? uiText(language)('toolExecutionBlock.contextCompactionFailed')
      : cancelled
        ? uiText(language)('toolExecutionBlock.contextCompactionStopped')
        : uiText(language)('toolExecutionBlock.contextCompacted');

  return (
    <div
      ref={blockRef}
      className={`tool-execution-block runtime-context-compaction ${expanded ? 'expanded' : ''} ${running ? 'running' : ''}`}
    >
      <button
        className="tool-execution-summary"
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        {running ? (
          <LoaderCircle
            className="runtime-context-compaction-spinner"
            size={16}
            aria-hidden="true"
          />
        ) : (
          <ToolLogo name={execution.name} size={16} />
        )}
        <span className="tool-execution-label" role="status" aria-live="polite">
          {label}
        </span>
        <ChevronDown size={16} className={expanded ? 'expanded' : ''} />
      </button>
      {expanded && (
        <ToolExecutionDetails count={executions.length} selectedExecutionId={null}>
          {executions.slice().reverse().map((item) => (
            <RuntimeContextCompactionDetail
              key={item.id}
              execution={item}
              active={active}
              language={language}
            />
          ))}
        </ToolExecutionDetails>
      )}
    </div>
  );
}

function RuntimeContextCompactionDetail({
  execution,
  active,
  language,
  embedded = false,
}: {
  execution: ChatToolExecution;
  active: boolean;
  language: AppLanguage;
  embedded?: boolean;
}) {
  const metadata = execution.metadata;
  const running = active && isToolRunning(execution);
  const failed = execution.state === 'failed';
  const cancelled = execution.state === 'cancelled' ||
    (!active && isToolRunning(execution));
  const duration = formatDuration(execution.durationMs);
  const attempt = finiteMetadataNumber(metadata.attempt);
  const estimatedInputTokens = finiteMetadataNumber(metadata.estimatedInputTokens);
  const conversationTokens = finiteMetadataNumber(metadata.compactionTriggerTokens);
  const precedingTurnCount = finiteMetadataNumber(
    metadata.summarizedTurnCount ?? metadata.precedingTurnCount,
  );
  const activeTurnIncluded =
    metadata.activeTurnCheckpointed === true || metadata.activeTurnIncluded === true;
  const scope = [
    precedingTurnCount != null && precedingTurnCount > 0
      ? uiText(language)('tools.precedingTurns', { count: precedingTurnCount })
      : '',
    activeTurnIncluded
      ? uiText(language)('toolExecutionBlock.completedActiveTurnWork')
      : '',
  ].filter(Boolean).join(uiText(language)('toolExecutionBlock.and'));
  const status = running
    ? attempt && attempt > 1
      ? uiText(language)('toolExecutionBlock.retryingAttempt', { attempt })
      : uiText(language)('toolExecutionBlock.compacting')
    : failed
      ? uiText(language)('automationPanel.failed')
      : cancelled
        ? uiText(language)('toolExecutionBlock.stopped')
        : uiText(language)('composerLayoutSettings.done');
  const pressure = estimatedInputTokens != null && conversationTokens != null && conversationTokens > 0
    ? `${(estimatedInputTokens / conversationTokens * 100).toFixed(1)}%`
    : '';
  const tokenUsage = estimatedInputTokens != null && conversationTokens != null
    ? `${formatTokenCount(estimatedInputTokens)} / ${formatTokenCount(conversationTokens)}`
    : '';
  const exactUsage = estimatedInputTokens != null && conversationTokens != null
    ? `${estimatedInputTokens.toLocaleString()} / ${conversationTokens.toLocaleString()} tokens`
    : undefined;
  const failureMessage = typeof metadata.message === 'string'
    ? metadata.message.trim()
    : '';

  return (
    <section className={`${embedded ? '' : 'tool-execution-detail '}runtime-context-compaction-detail`} data-execution-id={embedded ? undefined : execution.id}>
      {!embedded && <header>
        <ToolLogo name={execution.name} size={16} />
        <strong>{uiText(language)('toolExecutionBlock.contextMaintenance')}</strong>
        <span>
          {duration ? `${status} · ${duration}` : status}
        </span>
      </header>}
      <p>
        {execution.state === 'completed' && scope
          ? uiText(language)('toolExecutionBlock.convertedIntoResumableFactsTheOriginalConversation', { scope })
          : failed || cancelled
            ? uiText(language)('toolExecutionBlock.checkpointNotApplied')
            : uiText(language)('toolExecutionBlock.convertingCompletedContextIntoResumableFacts')}
      </p>
      {(pressure || tokenUsage) && (
        <p className="runtime-context-compaction-metrics" title={exactUsage}>
          {[
            tokenUsage
              ? uiText(language)('toolExecutionBlock.conversationContext', { tokenUsage })
              : '',
            pressure
              ? uiText(language)('toolExecutionBlock.triggeredAt', { pressure })
              : '',
          ].filter(Boolean).join(' · ')}
        </p>
      )}
      {failureMessage && <p className="runtime-context-compaction-error">{failureMessage}</p>}
    </section>
  );
}

function finiteMetadataNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function formatTokenCount(value: number) {
  const rounded = Math.max(0, Math.round(value));
  return rounded >= 1_000
    ? `${(rounded / 1_000).toFixed(rounded >= 100_000 ? 0 : 1)}k`
    : String(rounded);
}

function browserStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function parseToolOutputJson(value: string) {
  const text = value.trim();
  if (!text.startsWith('{')) {
    return {};
  }
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return {};
  }
}

function summarizeRecord(value: Record<string, unknown>) {
  const entries = Object.entries(value).filter(([, raw]) => raw != null && raw !== '');
  if (entries.length === 0) {
    return '-';
  }
  return entries
    .slice(0, 6)
    .map(([key, raw]) => `${key}: ${String(raw)}`)
    .join(' · ');
}

function summarizeWorkerContractDefaults(value: Record<string, unknown>) {
  const entries = Object.entries(value).filter(([, raw]) => raw != null && raw !== '');
  if (entries.length === 0) {
    return '';
  }
  return entries
    .slice(0, 6)
    .map(([key, raw]) => {
      if (Array.isArray(raw)) {
        return `${key}: ${raw.join(', ')}`;
      }
      if (raw && typeof raw === 'object') {
        return `${key}: ${summarizeRecord(asRecord(raw))}`;
      }
      return `${key}: ${String(raw)}`;
    })
    .join(' · ');
}

function summarizeWriteScope(scope: string[]) {
  if (scope.length === 0) {
    return '';
  }
  const visible = scope.slice(0, 4).join(', ');
  return scope.length > 4 ? `${visible} +${scope.length - 4}` : visible;
}

function summarizeIoManifest(manifest: Record<string, unknown>) {
  const keys = ['reads', 'writes', 'exports', 'consumes'];
  const parts = keys
    .map((key) => {
      const value = summarizeLooseValue(manifest[key]);
      return value ? `${key}: ${value}` : '';
    })
    .filter(Boolean);
  if (parts.length > 0) {
    return parts.join(' · ');
  }
  return summarizeRecord(manifest);
}

function hasDeferredExecutionDetails(execution: ChatToolExecution) {
  return execution.metadata.nativeResultDeferred === true ||
    execution.metadata.workspaceChangeDetailsDeferred === true;
}

type VerificationAssertionItem = {
  label: string;
  status: string;
  summary: string;
};

function normalizeAssertionResults(value: unknown): VerificationAssertionItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (item == null || typeof item !== 'object' || Array.isArray(item)) return null;
      const record = asRecord(item);
      const label = nonEmptyString(record.label) ?? '';
      const passed = typeof record.passed === 'boolean' ? record.passed : undefined;
      const summary = nonEmptyString(record.summary) ?? '';
      if (!label || passed === undefined) return null;
      return { label, status: passed ? 'passed' : 'failed', summary };
    })
    .filter((item): item is VerificationAssertionItem => item != null);
}

function summarizeAssertionResults(items: VerificationAssertionItem[]) {
  const visible = items
    .slice(0, 4)
    .map((item) =>
      [item.label, item.status ? `(${item.status})` : '', item.summary]
        .filter(Boolean)
        .join(' '),
    )
    .join(' · ');
  return items.length > 4 ? `${visible} +${items.length - 4}` : visible;
}

function stringArrayLoose(value: unknown) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map(summarizeLooseValue)
    .map((item) => item.trim())
    .filter(Boolean);
}

function summarizeLooseValue(value: unknown): string {
  if (value == null || value === '') {
    return '';
  }
  if (Array.isArray(value)) {
    return value.map(summarizeLooseValue).filter(Boolean).join(', ');
  }
  if (typeof value === 'object') {
    const record = asRecord(value);
    const title = nonEmptyString(
      record.label ?? record.name ?? record.id ?? record.path ?? record.summary,
    );
    if (title) {
      return title;
    }
    return summarizeRecord(record);
  }
  return String(value).trim();
}

function summarizeSubagentWriteLease(
  lease: NonNullable<SubagentDispatchResult['writeLease']>,
) {
  const conflictText = lease.conflicts.length > 0
    ? `conflicts: ${lease.conflicts.slice(0, 2).map(summarizeWriteLeaseConflict).join(' | ')}`
    : '';
  return [
    lease.status ? `lease: ${lease.status}` : 'lease',
    lease.policy ? `policy: ${lease.policy}` : '',
    lease.scope.length > 0 ? `scope: ${summarizeWriteScope(lease.scope)}` : '',
    conflictText,
    lease.reason ? `reason: ${lease.reason}` : '',
  ].filter(Boolean).join(' · ');
}

function summarizeWriteLeaseRecord(value: Record<string, unknown>) {
  const scope = stringArray(value.scope);
  const conflicts = Array.isArray(value.conflicts)
    ? value.conflicts.map(asRecord)
    : [];
  return [
    nonEmptyString(value.status) ? `status: ${String(value.status)}` : '',
    nonEmptyString(value.policy) ? `policy: ${String(value.policy)}` : '',
    scope.length > 0 ? `scope: ${summarizeWriteScope(scope)}` : '',
    conflicts.length > 0
      ? `conflicts: ${conflicts.slice(0, 2).map(summarizeWriteLeaseConflict).join(' | ')}`
      : '',
    nonEmptyString(value.reason) ? `reason: ${String(value.reason)}` : '',
  ].filter(Boolean).join(' · ');
}

function summarizeWriteLeaseConflict(value: Record<string, unknown>) {
  const scope = stringArray(value.scope ?? value.write_scope ?? value.writeScope);
  return [
    nonEmptyString(value.task_id ?? value.taskId)
      ? `task: ${String(value.task_id ?? value.taskId)}`
      : '',
    scope.length > 0 ? summarizeWriteScope(scope) : '',
    nonEmptyString(value.reason) ? String(value.reason) : '',
  ].filter(Boolean).join(' ');
}

function nonEmptyString(value: unknown) {
  const text = value == null ? '' : String(value).trim();
  return text || undefined;
}

function stringArray(value: unknown) {
  return Array.isArray(value)
    ? value.map((item) => String(item ?? '').trim()).filter(Boolean)
    : [];
}

function ToolExecutionRow({
  execution, kind, message, language, active, expanded, onToggle,
  detailsDeferred, detailsStatus, onRetryDetails,
  showImagePreviews,
}: {
  execution: ChatToolExecution;
  kind: ToolRowKind;
  message: ChatMessage;
  language: AppLanguage;
  active: boolean;
  expanded: boolean;
  onToggle: () => void;
  detailsDeferred: boolean;
  detailsStatus?: 'loading' | 'loaded' | 'failed';
  onRetryDetails: () => void;
  showImagePreviews: boolean;
}) {
  const rowRef = useRef<HTMLElement>(null);
  const detailId = useId();
  const waiting = active && (execution.state === 'awaiting_permission' || execution.state === 'awaiting_solution');
  const status = toolActivityStatus(execution, language, active);
  const terminalOutcome = toolTerminalOutcome(execution);
  const label = kind === 'dispatch' ? uiText(language)('toolExecutionBlock.dispatchReceipt')
    : toolActionTitle(execution, language, kind);
  const showStatus = waiting || terminalOutcome === 'failed' || terminalOutcome === 'stopped' ||
    (kind !== 'direct' && (execution.state !== 'completed' || terminalOutcome === 'running'));
  return (
    <section ref={rowRef} className={`tool-execution-detail ${expanded ? 'expanded' : ''}`} data-execution-id={execution.id}>
      <button className="tool-execution-row"
        type="button" aria-expanded={expanded} aria-controls={expanded ? detailId : undefined}
        aria-label={`${label} · ${status}`}
        onClick={() => preserveScrollPositionForToggle(rowRef.current, onToggle)}>
        <ToolLogo name={execution.name} size={14} />
        <span className="tool-execution-caption">
          <span className="tool-execution-row-label">{label}</span>
          {showStatus && <span className="tool-execution-row-status">{status}</span>}
        </span>
        <ChevronDown size={13} className={expanded ? 'expanded' : ''} />
      </button>
      {expanded && (
        <div id={detailId} className="tool-execution-row-content">
          {detailsDeferred ? (
            <div className="tool-execution-detail-status" role="status">
              {detailsStatus === 'failed' || detailsStatus === 'loaded' ? <>
                <span>{uiText(language)('toolExecutionBlock.executionDetailsAreUnavailable')}</span>
                <button type="button" onClick={onRetryDetails}><RefreshCw size={13} />{uiText(language)('common.retry')}</button>
              </> : <><LoaderCircle size={13} /><span>{uiText(language)('toolExecutionBlock.loadingDetails')}</span></>}
            </div>
          ) : isContextCompactionPresentationExecution(execution) ? (
            <RuntimeContextCompactionDetail execution={execution} active={active} language={language} embedded />
          ) : (
            <ToolExecutionDetail execution={execution} message={message} language={language} showImagePreviews={showImagePreviews} />
          )}
        </div>
      )}
    </section>
  );
}

function ToolExecutionDetail({
  execution,
  message,
  language,
  showImagePreviews,
}: {
  execution: ChatToolExecution;
  message: ChatMessage;
  language: AppLanguage;
  showImagePreviews: boolean;
}) {
  const host = useContext(ConversationHostContext);
  const [outputWrapped, setOutputWrapped] = useState(false);
  const summary = execution.summary.trim();
  const hasSummary = summary && summary !== execution.name && summary !== displayToolName(execution.name, language) &&
    summary !== execution.metadata.displayTitle;
  const error = asRecord(execution.metadata.error);
  const failureMessage = isDisplayTitleCallFailure(execution)
    ? uiText(language)('toolExecutionState.displayTitleCallFailure')
    : typeof error.message === 'string' ? error.message : '';
  const terminal = terminalReceipt(execution.name, execution.metadata.nativeResult, execution.metadata.actionManifest);
  const output = useMemo(() => {
    if (!terminal) return execution.output;
    const streams = [terminal.stdout, terminal.stderr]
      .filter((stream): stream is string => typeof stream === 'string' && !!stream)
      .map(stream => formatLogPreview(stream).content);
    if (streams.length === 2 && !streams[0].endsWith('\n')) return streams.join('\n');
    return streams.join('');
  }, [execution.output, terminal]);
  const showSummary = hasSummary && summary !== error.message && summary !== failureMessage;
  const showOutput = Boolean(output.trim());
  const childExecutions = subagentChildToolExecutions(execution);
  const runtimeInfo = runtimeProfileInfoFromExecution(execution);
  const terminalSessionId = typeof terminal?.terminalSessionId === 'string' && terminal.state === 'running' ? terminal.terminalSessionId : '';
  const sessionId = host?.sessionId ?? message.conversationId;
  const hookDecision = toolHookDecisionFromExecution(execution);
  const planningAssessment = planningAssessmentFromExecution(execution);
  const auditSignals = subagentAuditSignalsFromExecution(execution);
  const workerInfo = workerProfileInfoFromExecution(execution);
  const dispatchPlan = planDispatchInfoFromExecution(execution);
  return (
    <div className="tool-execution-body">
      {terminalSessionId && sessionId && <TerminalTaskStatus key={terminalSessionId} sessionId={sessionId} terminalSessionId={terminalSessionId} runtime={host?.runtime} language={language} />}
      {(showSummary || showOutput) && (
        <div className="tool-execution-detail-toolbar">
          {showSummary && <pre className="tool-execution-input">{summary}</pre>}
          {showOutput && <div className="tool-output-actions">
            <button
              className="tool-output-toggle"
              type="button"
              title={outputWrapped ? (uiText(language)('toolExecutionBlock.noWrap')) : (uiText(language)('messageBubble.wrap'))}
              aria-label={outputWrapped ? (uiText(language)('toolExecutionBlock.noWrap')) : (uiText(language)('messageBubble.wrap'))}
              aria-pressed={outputWrapped}
              onClick={() => setOutputWrapped(value => !value)}
            >
              <WrapText size={14} />
            </button>
            <button
              className="tool-output-toggle"
              type="button"
              title={uiText(language)('toolExecutionBlock.copyOutput')}
              aria-label={uiText(language)('toolExecutionBlock.copyOutput')}
              onClick={() => void copyText(output).catch(() => undefined)}
            >
              <Copy size={14} />
            </button>
          </div>}
        </div>
      )}
      {failureMessage && failureMessage !== output && <p className="tool-execution-error">{failureMessage}</p>}
      {asRecord(error.details).resultValidationFailed === true && <p className="tool-execution-error">{uiText(language)('toolExecutionBlock.theServerReturnedAResultButClient')}</p>}
      <RuntimeProfileBadge info={runtimeInfo} />
      <WorkerProfileBadge info={workerInfo} />
      {planningAssessment && (
        <PlanningAssessmentNotice language={language} />
      )}
      {!host && dispatchPlan && (
        <PlanDispatchAdvisorPanel
          plan={dispatchPlan}
          language={language}
          sessionId={message.conversationId ?? ''}
          turnId={message.turnId}
        />
      )}
      {hookDecision && <ToolHookDecisionNotice decision={hookDecision} />}
      {auditSignals && (
        <SubagentAuditSignalsPanel signals={auditSignals} language={language} />
      )}

      <SubagentChildTools
        executions={childExecutions}
        language={language}
      />
      {showImagePreviews && <ToolImageArtifactViewer
        artifacts={execution.artifacts}
        language={language}
      />}
      {showOutput && (
        <pre className={`tool-execution-output ${outputWrapped ? 'wrapped' : ''}`} tabIndex={0}
          aria-label={uiText(language)('toolExecutionBlock.toolOutput')}>
          {output}
        </pre>
      )}
      {(terminal?.stdoutTruncated === true || terminal?.stderrTruncated === true) &&
        <span>{uiText(language)('toolExecutionBlock.outputTruncated')}</span>}
    </div>
  );
}

type WorkerDispatchRecommendation = {
  agentName: string;
  runtimeProfile: string;
  resolvedRuntimeProfile: string;
  expectedHookSet: string;
  workerContractPolicy: string;
  workerContractDefaults: Record<string, unknown>;
  dispatchDecision: string;
  dispatchReady?: boolean;
  requiresUserApproval?: boolean;
  parentAutoDispatchExpected?: boolean;
  parentAutoDispatchPolicy: string;
  whyNotParentDirect: string;
  whyNotSubagent: string;
  writeScopeConfidence: string;
  dispatchGroupId: string;
  dispatchGroupNodeIds: string[];
  executionChannel: string;
  writeScope: string[];
  writeLease: Record<string, unknown>;
  ioManifest: Record<string, unknown>;
  successAssertions: string[];
  assertionResults: VerificationAssertionItem[];
  verificationLevel: string;
  lane: string;
  planNodeId: string;
  exitCondition: string;
  task: string;
  raw: Record<string, unknown>;
};

type PlanDispatchInfo = {
  advisor: Record<string, unknown>;
  candidates: WorkerDispatchRecommendation[];
};

function PlanDispatchAdvisorPanel({
  plan,
  language,
  sessionId,
  turnId,
}: {
  plan: PlanDispatchInfo;
  language: AppLanguage;
  sessionId: string;
  turnId?: string;
}) {
  const advisorText = summarizeDispatchAdvisor(plan.advisor, language);
  const groups = groupWorkerDispatchCandidates(plan.candidates);
  return (
    <section className="dispatch-advisor-panel">
      {advisorText && (
        <div className="dispatch-advisor-summary">
          <Network size={13} />
          <span>{advisorText}</span>
        </div>
      )}
      {groups.map((group) => (
        <div className="dispatch-candidate-group" key={group.id}>
          {group.label && (
            <div className="dispatch-candidate-group-label">{group.label}</div>
          )}
          {group.items.map((dispatch, index) => (
            <WorkerDispatchRecommendationCard
              key={`${dispatch.dispatchGroupId || 'candidate'}-${dispatch.planNodeId || index}-${dispatch.agentName}-${index}`}
              dispatch={dispatch}
              language={language}
              sessionId={sessionId}
              turnId={turnId}
            />
          ))}
        </div>
      ))}
    </section>
  );
}

function WorkerDispatchRecommendationCard({
  dispatch,
  language,
  sessionId,
  turnId,
}: {
  dispatch: WorkerDispatchRecommendation;
  language: AppLanguage;
  sessionId: string;
  turnId?: string;
}) {
  const [dispatching, setDispatching] = useState(false);
  const [result, setResult] = useState<SubagentDispatchResult | null>(null);
  const [error, setError] = useState('');
  const autoDispatchExpected =
    dispatch.parentAutoDispatchExpected === true &&
    dispatch.requiresUserApproval === false;
  const activeWriteScope =
    result?.writeScope && result.writeScope.length > 0
      ? result.writeScope
      : dispatch.writeScope;
  const rows = [
    [uiText(language)('toolExecutionBlock.agent'), dispatch.agentName],
    [uiText(language)('toolExecutionBlock.decision'), dispatch.dispatchDecision],
    [
      uiText(language)('toolExecutionBlock.ready'),
      dispatch.dispatchReady == null
        ? ''
        : dispatch.dispatchReady
          ? uiText(language)('subagentAuditSignalsPanel.yes')
          : uiText(language)('subagentAuditSignalsPanel.no'),
    ],
    [
      uiText(language)('toolExecutionBlock.approval'),
      dispatch.requiresUserApproval == null
        ? ''
        : dispatch.requiresUserApproval
          ? uiText(language)('toolExecutionBlock.userApprovalRequired')
          : uiText(language)('toolExecutionBlock.notRequired'),
    ],
    [
      uiText(language)('toolExecutionBlock.autoDispatch'),
      dispatch.parentAutoDispatchExpected == null
        ? ''
        : dispatch.parentAutoDispatchExpected
          ? uiText(language)('toolExecutionBlock.parentAgentCanDispatch')
          : uiText(language)('toolExecutionBlock.notExpected'),
    ],
    [
      uiText(language)('toolExecutionBlock.autoPolicy'),
      dispatch.parentAutoDispatchPolicy,
    ],
    [uiText(language)('toolExecutionBlock.channel'), dispatch.executionChannel],
    [uiText(language)('toolExecutionBlock.profile'), dispatch.runtimeProfile],
    [
      uiText(language)('toolExecutionBlock.resolved'),
      result?.resolvedRuntimeProfile ?? dispatch.resolvedRuntimeProfile,
    ],
    [
      uiText(language)('toolExecutionBlock.hookSet'),
      result?.resolvedHookSet ?? dispatch.expectedHookSet,
    ],
    [
      uiText(language)('toolExecutionBlock.contract'),
      dispatch.workerContractPolicy,
    ],
    [
      uiText(language)('toolExecutionBlock.defaults'),
      summarizeWorkerContractDefaults(dispatch.workerContractDefaults),
    ],
    [uiText(language)('toolExecutionBlock.group'), dispatch.dispatchGroupId],
    [
      uiText(language)('toolExecutionBlock.groupNodes'),
      dispatch.dispatchGroupNodeIds.join(', '),
    ],
    [uiText(language)('toolExecutionBlock.writeScope'), summarizeWriteScope(activeWriteScope)],
    [uiText(language)('toolExecutionBlock.scopeConfidence'), dispatch.writeScopeConfidence],
    [uiText(language)('toolExecutionBlock.lane'), dispatch.lane],
    [uiText(language)('toolExecutionBlock.planNode'), dispatch.planNodeId],
    [uiText(language)('toolExecutionBlock.exit'), dispatch.exitCondition],
    [
      uiText(language)('toolExecutionBlock.notParent'),
      dispatch.whyNotParentDirect,
    ],
    [
      uiText(language)('toolExecutionBlock.notTools'),
    ],
    [
      uiText(language)('toolExecutionBlock.notSubagent'),
      dispatch.whyNotSubagent,
    ],
  ].filter(([, value]) => value);
  const hasExecutionEvidence =
    Object.keys(dispatch.ioManifest).length > 0 ||
    dispatch.successAssertions.length > 0 ||
    dispatch.assertionResults.length > 0 ||
    Boolean(dispatch.verificationLevel);
  const prompt = workerDispatchPrompt(dispatch);
  const canDispatch = Boolean(sessionId.trim() && dispatch.agentName.trim() && prompt.trim());
  const accepted = result?.accepted && result.status !== 'rejected';
  const statusTone =
    result?.accepted && result.status !== 'rejected'
      ? 'accepted'
      : result || error
        ? 'rejected'
        : '';
  const resolvedStatus = [
    result?.resolvedRuntimeProfile || dispatch.resolvedRuntimeProfile
      ? `profile: ${result?.resolvedRuntimeProfile ?? dispatch.resolvedRuntimeProfile}`
      : '',
    result?.resolvedHookSet || dispatch.expectedHookSet
      ? `hooks: ${result?.resolvedHookSet ?? dispatch.expectedHookSet}`
      : '',
  ].filter(Boolean).join(' · ');
  const writeLeaseStatus = result?.writeLease
    ? summarizeSubagentWriteLease(result.writeLease)
    : '';
  const runDispatch = useCallback(async () => {
    if (!canDispatch || dispatching) {
      return;
    }
    setDispatching(true);
    setError('');
    try {
      const nextResult = await dispatchSubagent({
        sessionId,
        turnId,
        agentName: dispatch.agentName,
        prompt,
        runtimeProfile: dispatch.runtimeProfile,
        lane: dispatch.lane,
        planNodeId: dispatch.planNodeId,
        exitCondition: dispatch.exitCondition,
        writeScope: dispatch.writeScope,
        waitSeconds: 0,
      });
      setResult(nextResult);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setDispatching(false);
    }
  }, [canDispatch, dispatch, dispatching, prompt, sessionId, turnId]);

  return (
    <section className={`worker-dispatch-card ${statusTone}`}>
      <header>
        <Network size={14} />
        <strong>
          {autoDispatchExpected
            ? uiText(language)('toolExecutionBlock.parentAutoDispatchReady')
            : uiText(language)('toolExecutionBlock.recommendedWorkerDispatch')}
        </strong>
        <button
          className={autoDispatchExpected ? 'manual' : 'primary'}
          type="button"
          disabled={!canDispatch || dispatching}
          onClick={() => void runDispatch()}
        >
          {dispatching ? (
            <LoaderCircle size={13} />
          ) : accepted ? (
            <RefreshCw size={13} />
          ) : (
            <Play size={13} />
          )}
          <span>
            {dispatching
              ? uiText(language)('toolExecutionBlock.dispatching')
              : accepted
                ? (result?.reason === 'already_running' ? uiText(language)('toolExecutionBlock.reused') : (autoDispatchExpected ? uiText(language)('toolExecutionBlock.debugReuse') : uiText(language)('toolExecutionBlock.checkReuse')))
                : (autoDispatchExpected ? uiText(language)('toolExecutionBlock.manualDispatch') : uiText(language)('toolExecutionBlock.dispatch'))}
          </span>
        </button>
        <button
          type="button"
          onClick={() =>
            void copyText(JSON.stringify(dispatch.raw, null, 2)).catch(() => undefined)
          }
        >
          <Copy size={13} />
          <span>{uiText(language)('toolExecutionBlock.copy')}</span>
        </button>
      </header>
      {autoDispatchExpected && (
        <p className="worker-dispatch-status auto">
          {uiText(language)('toolExecutionBlock.noUserApprovalIsRequiredTheParent')}
        </p>
      )}
      {dispatch.task && <p>{dispatch.task}</p>}
      {!canDispatch && (
        <p className="worker-dispatch-status rejected">
          {uiText(language)('toolExecutionBlock.missingSessionAgentOrPromptCannotDispatch')}
        </p>
      )}
      {(result || error) && (
        <p className={`worker-dispatch-status ${statusTone || 'rejected'}`}>
          {workerDispatchResultText(result, error, language)}
        </p>
      )}
      {resolvedStatus && (
        <p className="worker-dispatch-status accepted">{resolvedStatus}</p>
      )}
      {writeLeaseStatus && (
        <p className={`worker-dispatch-status ${accepted ? 'accepted' : 'rejected'}`}>
          {writeLeaseStatus}
        </p>
      )}
      {result?.supervisor && (!result.accepted || result.status === 'rejected') && (
        <p className="worker-dispatch-status rejected">
          {[
            result.supervisor.counts
              ? `${uiText(language)('toolExecutionBlock.counts')}: ${summarizeRecord(result.supervisor.counts as unknown as Record<string, unknown>)}`
              : '',
            result.supervisor.limits
              ? `${uiText(language)('toolExecutionBlock.limits')}: ${summarizeRecord(result.supervisor.limits as unknown as Record<string, unknown>)}`
              : '',
          ].filter(Boolean).join(' · ')}
        </p>
      )}
      {rows.length > 0 && (
        <dl>
          {rows.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {hasExecutionEvidence && (
        <details className="worker-dispatch-evidence">
          <summary>
            {uiText(language)('toolExecutionBlock.ioAndVerification')}
          </summary>
          <dl>
            {dispatch.verificationLevel && (
              <div>
                <dt>{uiText(language)('toolExecutionBlock.verification')}</dt>
                <dd>{dispatch.verificationLevel}</dd>
              </div>
            )}
            {Object.keys(dispatch.ioManifest).length > 0 && (
              <div>
                <dt>{uiText(language)('toolExecutionBlock.io')}</dt>
                <dd>{summarizeIoManifest(dispatch.ioManifest)}</dd>
              </div>
            )}
            {dispatch.successAssertions.length > 0 && (
              <div>
                <dt>{uiText(language)('toolExecutionBlock.assertions')}</dt>
                <dd>{dispatch.successAssertions.join(' · ')}</dd>
              </div>
            )}
            {dispatch.assertionResults.length > 0 && (
              <div>
                <dt>{uiText(language)('toolExecutionBlock.results')}</dt>
                <dd>{summarizeAssertionResults(dispatch.assertionResults)}</dd>
              </div>
            )}
          </dl>
        </details>
      )}
    </section>
  );
}

function workerDispatchPrompt(dispatch: WorkerDispatchRecommendation) {
  return String(
    dispatch.raw.prompt ??
      dispatch.raw.task ??
      dispatch.raw.instruction ??
      dispatch.raw.user_input ??
      dispatch.raw.userInput ??
      dispatch.task,
  ).trim();
}

function workerDispatchResultText(
  result: SubagentDispatchResult | null,
  error: string,
  language: AppLanguage,
) {
  if (error) {
    return error;
  }
  if (!result) {
    return '';
  }
  if (!result.accepted || result.status === 'rejected') {
    if (result.reason === 'write_lease_conflict') {
      return result.message || (uiText(language)('toolExecutionBlock.writeLeaseConflict'));
    }
    return result.message || result.reason || (uiText(language)('toolExecutionBlock.dispatchRejected'));
  }
  const task = result.taskId ? ` · ${result.taskId}` : '';
  if (result.reason === 'already_running') {
    return uiText(language)('toolExecutionBlock.alreadyRunningReused', { task });
  }
  return uiText(language)('toolExecutionBlock.subagentDispatched', { task });
}

function planDispatchInfoFromExecution(
  execution: ChatToolExecution,
): PlanDispatchInfo | null {
  if (!/(^|_)plan$/i.test(execution.name) && execution.name !== 'plan') {
    return null;
  }
  const outputPayload = parseToolOutputJson(execution.output);
  const payloads = [
    execution.metadata,
    asRecord(execution.metadata.plan),
    asRecord(execution.metadata.result),
    asRecord(asRecord(execution.metadata.result).plan),
    outputPayload,
    asRecord(outputPayload.plan),
    asRecord(outputPayload.result),
    asRecord(asRecord(outputPayload.result).plan),
  ];
  const advisor = firstRecord(
    payloads.flatMap((payload) => [
      asRecord(payload.dispatch_advisor),
      asRecord(payload.dispatchAdvisor),
    ]),
  );
  const candidateItems = payloads.flatMap((payload) =>
    arrayRecords(payload.dispatch_candidates ?? payload.dispatchCandidates),
  );
  const candidates = candidateItems
    .map(normalizeWorkerDispatchRecord)
    .filter((item): item is WorkerDispatchRecommendation => item != null);
  if (candidates.length === 0) {
    const legacy = [
      execution.metadata.recommended_worker_dispatch,
      execution.metadata.recommendedWorkerDispatch,
      asRecord(execution.metadata.result).recommended_worker_dispatch,
      asRecord(execution.metadata.result).recommendedWorkerDispatch,
      outputPayload.recommended_worker_dispatch,
      outputPayload.recommendedWorkerDispatch,
      asRecord(outputPayload.result).recommended_worker_dispatch,
      asRecord(outputPayload.result).recommendedWorkerDispatch,
    ].map(asRecord);
    for (const candidate of legacy) {
      const normalized = normalizeWorkerDispatchRecord(candidate);
      if (normalized) {
        candidates.push(normalized);
        break;
      }
    }
  }
  if (Object.keys(advisor).length === 0 && candidates.length === 0) {
    return null;
  }
  return { advisor, candidates };
}

function firstRecord(values: Record<string, unknown>[]) {
  return values.find((value) => Object.keys(value).length > 0) ?? {};
}

function arrayRecords(value: unknown) {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

function groupWorkerDispatchCandidates(candidates: WorkerDispatchRecommendation[]) {
  const groups = new Map<string, WorkerDispatchRecommendation[]>();
  candidates.forEach((candidate, index) => {
    const groupKey = candidate.dispatchGroupId ||
      (candidate.dispatchGroupNodeIds.length > 1
        ? candidate.dispatchGroupNodeIds.join('|')
        : `single-${candidate.planNodeId || candidate.agentName || index}`);
    groups.set(groupKey, [...(groups.get(groupKey) ?? []), candidate]);
  });
  return Array.from(groups.entries()).map(([id, items]) => {
    const first = items[0];
    const groupNodes = first?.dispatchGroupNodeIds ?? [];
    const showLabel =
      Boolean(first?.dispatchGroupId) ||
      groupNodes.length > 1 ||
      items.length > 1 ||
      first?.executionChannel === 'parallel_writer';
    const labelParts = [
      first?.executionChannel === 'parallel_writer' ? 'parallel_writer' : '',
      first?.dispatchGroupId ? `group: ${first.dispatchGroupId}` : '',
      groupNodes.length > 0 ? `nodes: ${groupNodes.join(', ')}` : '',
      items.length > 1 ? `candidates: ${items.length}` : '',
    ].filter(Boolean);
    return {
      id,
      label: showLabel ? labelParts.join(' · ') : '',
      items,
    };
  });
}

function summarizeDispatchAdvisor(
  advisor: Record<string, unknown>,
  language: AppLanguage,
) {
  if (Object.keys(advisor).length === 0) {
    return '';
  }
  const currentNode = asRecord(advisor.current_node ?? advisor.currentNode);
  const currentNodeText =
    summarizeAdvisorValue(advisor.current_node ?? advisor.currentNode) ||
    summarizeAdvisorValue(
      currentNode.id ?? currentNode.node_id ?? currentNode.title ?? currentNode.name,
    );
  const recommendedExecution = nonEmptyString(
    advisor.recommended_execution ??
      advisor.recommendedExecution ??
      currentNode.recommended_execution ??
      currentNode.recommendedExecution,
  );
  const decision = nonEmptyString(
    advisor.dispatch_decision ??
      advisor.dispatchDecision ??
      currentNode.dispatch_decision ??
      currentNode.dispatchDecision,
  );
  const requiresApproval = optionalBoolean(
    advisor.requires_user_approval ??
      advisor.requiresUserApproval ??
      currentNode.requires_user_approval ??
      currentNode.requiresUserApproval,
  );
  const autoPolicy = nonEmptyString(
    advisor.parent_auto_dispatch_policy ??
      advisor.parentAutoDispatchPolicy ??
      currentNode.parent_auto_dispatch_policy ??
      currentNode.parentAutoDispatchPolicy,
  );
  const parts = [
    currentNodeText
      ? `${uiText(language)('toolExecutionBlock.node')}: ${currentNodeText}`
      : '',
    recommendedExecution
      ? `${uiText(language)('toolExecutionBlock.recommended')}: ${recommendedExecution}`
      : '',
    decision ? `${uiText(language)('toolExecutionBlock.decision')}: ${decision}` : '',
    requiresApproval === false
      ? uiText(language)('toolExecutionBlock.noUserApproval')
      : '',
    autoPolicy
      ? `${uiText(language)('toolExecutionBlock.autoPolicy')}: ${autoPolicy}`
      : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

function summarizeAdvisorValue(value: unknown) {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  const record = asRecord(value);
  if (Object.keys(record).length === 0) {
    return '';
  }
  const label = nonEmptyString(record.label ?? record.title ?? record.name);
  const id = nonEmptyString(record.id ?? record.node_id ?? record.nodeId);
  return [id, label && label !== id ? label : ''].filter(Boolean).join(' · ');
}

function normalizeWorkerDispatchRecord(
  value: Record<string, unknown>,
): WorkerDispatchRecommendation | null {
  if (Object.keys(value).length === 0) {
    return null;
  }
  const agentName = nonEmptyString(
    value.agent_name ?? value.agentName ?? value.name ?? value.agent,
  ) ?? '';
  const runtimeProfile = nonEmptyString(
    value.runtime_profile ??
      value.runtimeProfile ??
      value.agent_profile ??
      value.agentProfile,
  ) ?? '';
  const lane = nonEmptyString(value.lane ?? value.profile_lane ?? value.profileLane) ?? '';
  const resolvedRuntimeProfile = nonEmptyString(
    value.resolved_runtime_profile ?? value.resolvedRuntimeProfile,
  ) ?? '';
  const expectedHookSet = nonEmptyString(
    value.expected_hook_set ??
      value.expectedHookSet ??
      value.resolved_hook_set ??
      value.resolvedHookSet,
  ) ?? '';
  const workerContractPolicy = nonEmptyString(
    value.worker_contract_policy ?? value.workerContractPolicy,
  ) ?? '';
  const workerContractDefaults = asRecord(
    value.worker_contract_defaults ?? value.workerContractDefaults,
  );
  const dispatchDecision = nonEmptyString(
    value.dispatch_decision ?? value.dispatchDecision,
  ) ?? '';
  const dispatchReady = optionalBoolean(value.dispatch_ready ?? value.dispatchReady);
  const requiresUserApproval = optionalBoolean(
    value.requires_user_approval ?? value.requiresUserApproval,
  );
  const parentAutoDispatchExpected = optionalBoolean(
    value.parent_auto_dispatch_expected ?? value.parentAutoDispatchExpected,
  );
  const parentAutoDispatchPolicy = nonEmptyString(
    value.parent_auto_dispatch_policy ?? value.parentAutoDispatchPolicy,
  ) ?? '';
  const whyNotParentDirect = nonEmptyString(
    value.why_not_parent_direct ?? value.whyNotParentDirect,
  ) ?? '';
  const whyNotSubagent = nonEmptyString(
    value.why_not_subagent ?? value.whyNotSubagent,
  ) ?? '';
  const writeScopeConfidence = nonEmptyString(
    value.write_scope_confidence ?? value.writeScopeConfidence,
  ) ?? '';
  const dispatchGroupId = nonEmptyString(
    value.dispatch_group_id ?? value.dispatchGroupId,
  ) ?? '';
  const dispatchGroupNodeIds = stringArray(
    value.dispatch_group_node_ids ?? value.dispatchGroupNodeIds,
  );
  const executionChannel = nonEmptyString(
    value.execution_channel ?? value.executionChannel,
  ) ?? '';
  const writeScope = stringArray(
    value.write_scope ??
      value.writeScope ??
      value.subagent_write_scope ??
      value.subagentWriteScope,
  );
  const writeLease = asRecord(
    value.write_lease ??
      value.writeLease ??
      value.subagent_write_lease ??
      value.subagentWriteLease,
  );
  const ioManifest = asRecord(value.io_manifest ?? value.ioManifest);
  const successAssertions = stringArrayLoose(
    value.success_assertions ?? value.successAssertions,
  );
  const assertionResults = normalizeAssertionResults(
    value.assertion_results ?? value.assertionResults,
  );
  const verificationLevel = nonEmptyString(
    value.verification_level ?? value.verificationLevel,
  ) ?? '';
  const planNodeId = nonEmptyString(
    value.plan_node_id ?? value.planNodeId ?? value.node_id ?? value.nodeId,
  ) ?? '';
  const exitCondition = nonEmptyString(
    value.exit_condition ?? value.exitCondition,
  ) ?? '';
  const task = nonEmptyString(
    value.task ?? value.prompt ?? value.instruction ?? value.title ?? value.summary,
  ) ?? '';
  if (!agentName && !runtimeProfile && !lane && !planNodeId && !exitCondition) {
    return null;
  }
  return {
    agentName,
    runtimeProfile,
    resolvedRuntimeProfile,
    expectedHookSet,
    workerContractPolicy,
    workerContractDefaults,
    dispatchDecision,
    dispatchReady,
    requiresUserApproval,
    parentAutoDispatchExpected,
    parentAutoDispatchPolicy,
    whyNotParentDirect,
    whyNotSubagent,
    writeScopeConfidence,
    dispatchGroupId,
    dispatchGroupNodeIds,
    executionChannel,
    writeScope,
    writeLease,
    ioManifest,
    successAssertions,
    assertionResults,
    verificationLevel,
    lane,
    planNodeId,
    exitCondition,
    task,
    raw: value,
  };
}

function optionalBoolean(value: unknown) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === 'yes') {
      return true;
    }
    if (normalized === 'false' || normalized === 'no') {
      return false;
    }
  }
  return undefined;
}

function workerProfileInfoFromExecution(execution: ChatToolExecution) {
  const metadata = execution.metadata;
  const outputPayload = parseToolOutputJson(execution.output);
  const candidate = normalizeWorkerDispatchRecord({
    agent_name:
      metadata.agent_name ??
      metadata.agentName ??
      metadata.subagent_name ??
      metadata.subagentName ??
      outputPayload.agent_name ??
      outputPayload.agentName,
    runtime_profile:
      metadata.runtime_profile ??
      metadata.runtimeProfile ??
      metadata.subagent_runtime_profile ??
      metadata.subagentRuntimeProfile ??
      outputPayload.runtime_profile ??
      outputPayload.runtimeProfile,
    lane:
      metadata.lane ??
      metadata.subagent_lane ??
      metadata.subagentLane ??
      outputPayload.lane,
    plan_node_id:
      metadata.plan_node_id ??
      metadata.planNodeId ??
      metadata.subagent_plan_node_id ??
      metadata.subagentPlanNodeId ??
      outputPayload.plan_node_id ??
      outputPayload.planNodeId,
    exit_condition:
      metadata.exit_condition ??
      metadata.exitCondition ??
      outputPayload.exit_condition ??
      outputPayload.exitCondition,
    resolved_runtime_profile:
      metadata.resolved_runtime_profile ??
      metadata.resolvedRuntimeProfile ??
      metadata.subagent_resolved_runtime_profile ??
      metadata.subagentResolvedRuntimeProfile ??
      outputPayload.resolved_runtime_profile ??
      outputPayload.resolvedRuntimeProfile,
    expected_hook_set:
      metadata.expected_hook_set ??
      metadata.expectedHookSet ??
      metadata.resolved_hook_set ??
      metadata.resolvedHookSet ??
      metadata.subagent_resolved_hook_set ??
      metadata.subagentResolvedHookSet ??
      outputPayload.expected_hook_set ??
      outputPayload.expectedHookSet ??
      outputPayload.resolved_hook_set ??
      outputPayload.resolvedHookSet,
    worker_contract_policy:
      metadata.worker_contract_policy ??
      metadata.workerContractPolicy ??
      outputPayload.worker_contract_policy ??
      outputPayload.workerContractPolicy,
    worker_contract_defaults:
      metadata.worker_contract_defaults ??
      metadata.workerContractDefaults ??
      outputPayload.worker_contract_defaults ??
      outputPayload.workerContractDefaults,
    dispatch_decision:
      metadata.dispatch_decision ??
      metadata.dispatchDecision ??
      outputPayload.dispatch_decision ??
      outputPayload.dispatchDecision,
    dispatch_ready:
      metadata.dispatch_ready ??
      metadata.dispatchReady ??
      outputPayload.dispatch_ready ??
      outputPayload.dispatchReady,
    write_scope_confidence:
      metadata.write_scope_confidence ??
      metadata.writeScopeConfidence ??
      outputPayload.write_scope_confidence ??
      outputPayload.writeScopeConfidence,
    execution_channel:
      metadata.execution_channel ??
      metadata.executionChannel ??
      outputPayload.execution_channel ??
      outputPayload.executionChannel,
    write_scope:
      metadata.write_scope ??
      metadata.writeScope ??
      metadata.subagent_write_scope ??
      metadata.subagentWriteScope ??
      outputPayload.write_scope ??
      outputPayload.writeScope,
    write_lease:
      metadata.write_lease ??
      metadata.writeLease ??
      metadata.subagent_write_lease ??
      metadata.subagentWriteLease ??
      outputPayload.write_lease ??
      outputPayload.writeLease,
  });
  if (!candidate) {
    return '';
  }
  const parts = [
    candidate.agentName ? `agent: ${candidate.agentName}` : '',
    candidate.dispatchDecision ? `decision: ${candidate.dispatchDecision}` : '',
    candidate.dispatchReady != null ? `ready: ${candidate.dispatchReady ? 'yes' : 'no'}` : '',
    candidate.executionChannel ? `channel: ${candidate.executionChannel}` : '',
    candidate.runtimeProfile ? `profile: ${candidate.runtimeProfile}` : '',
    candidate.resolvedRuntimeProfile ? `resolved: ${candidate.resolvedRuntimeProfile}` : '',
    candidate.expectedHookSet ? `hooks: ${candidate.expectedHookSet}` : '',
    candidate.workerContractPolicy ? `policy: ${candidate.workerContractPolicy}` : '',
    Object.keys(candidate.workerContractDefaults).length > 0
      ? `defaults: ${summarizeWorkerContractDefaults(candidate.workerContractDefaults)}`
      : '',
    candidate.writeScope.length > 0 ? `scope: ${summarizeWriteScope(candidate.writeScope)}` : '',
    candidate.writeScopeConfidence ? `scope confidence: ${candidate.writeScopeConfidence}` : '',
    Object.keys(candidate.writeLease).length > 0
      ? `lease: ${summarizeWriteLeaseRecord(candidate.writeLease)}`
      : '',
    candidate.lane ? `lane: ${candidate.lane}` : '',
    candidate.planNodeId ? `node: ${candidate.planNodeId}` : '',
  ].filter(Boolean);
  return parts.join(' · ');
}


function formatDuration(durationMs: number) {
  if (durationMs <= 0) {
    return '';
  }
  if (durationMs >= 1000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }
  return `${Math.round(durationMs)}ms`;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
