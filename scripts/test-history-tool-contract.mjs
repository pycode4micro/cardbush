import { readSourceFile } from './helpers/read-source-file.cjs';
import { readAppViewSources } from './helpers/app-view-sources.mjs';
import assert from 'node:assert/strict';
import { assertUiMessage } from './helpers/ui-message-contract.mjs';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import ts from 'typescript';
import { isInternalSessionMessage } from '@cardbush/bush-protocol';
import { loadChatTranscript } from './helpers/load-chat-transcript.mjs';

const modulePath = path.join(
  process.cwd(),
  'src',
  'backend',
  'historyToolAssociation.ts',
);
const { attachHistoryToolExecutions } = await loadChatTranscript({
  source: `export * from ${JSON.stringify(modulePath)};`,
});

const contextCompactionPresentationPath = path.join(
  process.cwd(),
  'src',
  'backend',
  'contextCompactionPresentation.ts',
);
const contextCompactionPresentationSource = readSourceFile(
  contextCompactionPresentationPath,
  'utf8',
);
const contextCompactionPresentationTranspiled = ts.transpileModule(
  contextCompactionPresentationSource,
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  },
);
const contextCompactionPresentationModule = { exports: {} };
vm.runInNewContext(contextCompactionPresentationTranspiled.outputText, {
  module: contextCompactionPresentationModule,
  exports: contextCompactionPresentationModule.exports,
  Date,
  Map,
  Number,
});
const { contextCompactionPresentationExecutions } =
  contextCompactionPresentationModule.exports;
const compactionEnvelope = {
  protocol: 'bush.runtime_event.v1',
  requestId: 'request-compaction',
  sessionId: 'session-compaction',
  turnId: 'turn-compaction',
};
const contextCompactionExecutions = contextCompactionPresentationExecutions([
  {
    ...compactionEnvelope,
    eventId: 'event-compaction-start',
    sequence: 8,
    createdAt: '2026-09-03T00:00:00.000Z',
    kind: 'context_compaction_started',
    payload: {
      compactionId: 'context_compaction:turn-compaction:1',
      round: 4,
      attempt: 1,
      assistantMessageId: 'assistant-before-compaction',
      assistantContentOffset: 24,
      thresholdRatio: 0.95,
      triggerRatio: 0.961,
      estimatedInputTokens: 238_100,
      usableInputTokens: 247_808,
      compactionTriggerTokens: 235_417,
      normalOutputTokens: 8_192,
      compactionOutputTokens: 8_192,
      safetyTokens: 2_048,
      measurement: 'provider',
      precedingTurnCount: 3,
      activeTurnIncluded: true,
    },
  },
  {
    ...compactionEnvelope,
    eventId: 'event-compaction-completed',
    sequence: 10,
    createdAt: '2026-09-03T00:00:02.000Z',
    kind: 'context_compaction_completed',
    payload: {
      compactionId: 'context_compaction:turn-compaction:1',
      round: 4,
      attempt: 1,
      assistantMessageId: 'assistant-before-compaction',
      assistantContentOffset: 24,
      summarizedTurnCount: 3,
      activeTurnCheckpointed: true,
    },
  },
]);
assert.equal(contextCompactionExecutions.length, 1);
assert.equal(contextCompactionExecutions[0].state, 'completed');
assert.equal(contextCompactionExecutions[0].durationMs, 2_000);
assert.equal(contextCompactionExecutions[0].sequence, 8);
assert.equal(contextCompactionExecutions[0].contentOffset, 24);
assert.equal(contextCompactionExecutions[0].contentOffsetExplicit, true);
assert.equal(
  contextCompactionExecutions[0].assistantMessageId,
  'assistant-before-compaction',
);
assert.equal(contextCompactionExecutions[0].metadata.summarizedTurnCount, 3);
assert.equal(contextCompactionExecutions[0].metadata.compactionTriggerTokens, 235_417, 'compaction history preserves the actual conversation budget');
assert.equal(contextCompactionExecutions[0].metadata.normalOutputTokens, 8_192);
assert.equal('summary' in contextCompactionExecutions[0].metadata, false);

const retriedContextCompaction = contextCompactionPresentationExecutions([
  {
    ...compactionEnvelope,
    eventId: 'event-compaction-start-retry',
    sequence: 10,
    createdAt: '2026-09-03T00:01:00.000Z',
    kind: 'context_compaction_started',
    payload: {
      compactionId: 'context_compaction:turn-compaction:2',
      round: 5,
      attempt: 1,
      thresholdRatio: 0.95,
      triggerRatio: 0.97,
      estimatedInputTokens: 240_000,
      usableInputTokens: 247_808,
      measurement: 'provider',
      precedingTurnCount: 0,
      activeTurnIncluded: true,
      activeThroughMessageId: 'tool-result-4',
    },
  },
  {
    ...compactionEnvelope,
    eventId: 'event-compaction-retry',
    sequence: 11,
    createdAt: '2026-09-03T00:01:01.000Z',
    kind: 'context_compaction_retrying',
    payload: {
      compactionId: 'context_compaction:turn-compaction:2',
      round: 6,
      attempt: 2,
      reason: 'checkpoint_not_atomic',
      message: 'checkpoint_context must be called alone.',
    },
  },
  {
    ...compactionEnvelope,
    eventId: 'event-compaction-completed-retry',
    sequence: 12,
    createdAt: '2026-09-03T00:01:02.000Z',
    kind: 'context_compaction_completed',
    payload: {
      compactionId: 'context_compaction:turn-compaction:2',
      round: 6,
      attempt: 2,
      summarizedTurnCount: 0,
      activeTurnCheckpointed: true,
      activeThroughMessageId: 'tool-result-4',
    },
  },
]);
assert.equal(retriedContextCompaction[0].state, 'completed');
assert.equal(
  'message' in retriedContextCompaction[0].metadata,
  false,
  'A successful retry must not retain the prior correction as a failure message.',
);

const transcriptPresentationPath = path.join(
  process.cwd(),
  'src',
  'features',
  'chatMessages',
  'assistantTranscriptPresentation.ts',
);
const { coalesceAssistantTranscript } = await loadChatTranscript({
  source: `export * from ${JSON.stringify(transcriptPresentationPath)};`,
});

const messages = [
  { id: 'user-1', role: 'user', content: '检查项目', turnId: 'turn-1' },
  {
    id: 'assistant-1',
    messageId: 'assistant-1',
    role: 'assistant',
    content: '第一段',
    turnId: 'turn-1',
    metadata: { assistant_segment_index: 1 },
  },
  {
    id: 'assistant-2',
    messageId: 'assistant-2',
    role: 'assistant',
    content: '第二段',
    turnId: 'turn-1',
    metadata: { assistant_segment_index: 2 },
  },
];
const baseTool = {
  name: 'read_file',
  state: 'completed',
  summary: 'read',
  output: '',
  success: true,
  durationMs: 20,
  createdAt: '2026-08-12T08:00:00Z',
  contentOffset: 0,
  metadata: {},
};
const attached = attachHistoryToolExecutions(messages, [
  {
    ...baseTool,
    id: 'tool-exact',
    turnId: 'turn-1',
    assistantMessageId: 'assistant-1',
    assistantSegmentIndex: 1,
    sequence: 1,
  },
  {
    ...baseTool,
    id: 'tool-segment',
    turnId: 'turn-1',
    assistantSegmentIndex: 2,
    sequence: 2,
  },
]);

assert.equal(attached[1].toolExecutions[0].id, 'tool-exact');
assert.equal(attached[2].toolExecutions[0].id, 'tool-segment');

const toolCallAttached = attachHistoryToolExecutions([
  { id: 'user-tool-call', role: 'user', content: '读取文件', turnId: 'turn-tool-call' },
  {
    id: 'assistant-tool-call',
    role: 'assistant',
    content: '先读取文件。',
    turnId: 'turn-tool-call',
    metadata: { toolCalls: [{ id: 'tool-by-call-id', name: 'read_file' }] },
  },
  {
    id: 'assistant-tool-final',
    role: 'assistant',
    content: '读取完成。',
    turnId: 'turn-tool-call',
  },
], [{
  ...baseTool,
  id: 'tool-by-call-id',
  turnId: 'turn-tool-call',
  sequence: 1,
}]);
assert.equal(
  toolCallAttached[1].toolExecutions[0].id,
  'tool-by-call-id',
  'Persisted tools must reattach to the assistant message that issued the tool call.',
);
assert.equal(toolCallAttached[2].toolExecutions, undefined);

const stoppedTranscript = [
  {
    id: 'stopped-segment-1',
    role: 'assistant',
    turnId: 'turn-stopped-presentation',
    content: '先查看截图：',
    toolExecutions: [{
      ...baseTool,
      id: 'stopped-tool-1',
      contentOffset: 6,
    }],
  },
  {
    id: 'stopped-segment-2',
    role: 'assistant',
    turnId: 'turn-stopped-presentation',
    content: '',
    toolExecutions: [{
      ...baseTool,
      id: 'stopped-tool-2',
      contentOffset: 0,
    }],
  },
  {
    id: 'stopped-segment-3',
    role: 'assistant',
    turnId: 'turn-stopped-presentation',
    content: '',
    toolExecutions: [{
      ...baseTool,
      id: 'stopped-tool-3',
      contentOffset: 0,
    }],
  },
  {
    id: 'stopped-segment-4',
    role: 'assistant',
    turnId: 'turn-stopped-presentation',
    content: '换一种方式：',
    toolExecutions: [{
      ...baseTool,
      id: 'stopped-tool-4',
      contentOffset: 6,
    }],
  },
  {
    id: 'stopped-segment-5',
    role: 'assistant',
    turnId: 'turn-stopped-presentation',
    content: '',
    toolExecutions: [{
      ...baseTool,
      id: 'stopped-tool-5',
      contentOffset: 0,
    }],
  },
];
const compactStoppedTranscript = coalesceAssistantTranscript(stoppedTranscript);
assert.equal(
  compactStoppedTranscript.length,
  2,
  'Stopping must retain the live narration groups instead of rendering one history row per tool-only round.',
);
assert.deepEqual(
  Array.from(compactStoppedTranscript[0].toolExecutions, (execution) => execution.id),
  ['stopped-tool-1', 'stopped-tool-2', 'stopped-tool-3'],
);
assert.deepEqual(
  Array.from(compactStoppedTranscript[1].toolExecutions, (execution) => execution.id),
  ['stopped-tool-4', 'stopped-tool-5'],
);
assert.equal(
  compactStoppedTranscript[0].toolExecutions[1].contentOffset,
  stoppedTranscript[0].content.length,
  'A folded tool-only round must stay after the narration that preceded it.',
);
assert.equal(
  stoppedTranscript[1].toolExecutions[0].contentOffset,
  0,
  'Stopped presentation compaction must not mutate the archived transcript projection.',
);
const isolatedStoppedTranscript = coalesceAssistantTranscript([
  stoppedTranscript[0],
  {
    ...stoppedTranscript[1],
    id: 'different-turn-tool-round',
    turnId: 'different-turn',
  },
]);
assert.equal(
  isolatedStoppedTranscript.length,
  2,
  'Presentation compaction must not cross Turn boundaries.',
);
const attachmentBoundaryTranscript = coalesceAssistantTranscript([
  stoppedTranscript[0],
  {
    ...stoppedTranscript[1],
    id: 'attachment-tool-round',
    attachments: [{ id: 'artifact', name: 'result.png', type: 'image' }],
  },
]);
assert.equal(
  attachmentBoundaryTranscript.length,
  2,
  'Presentation compaction must not hide an attachment-bearing round.',
);

const toolOnlyRounds = Array.from({ length: 100 }, (_, index) => ({
  id: `tool-only-round-${index}`, role: 'assistant', turnId: 'compact-live', content: '',
  toolExecutions: [{ ...baseTool, id: `compact-tool-${index}`, assistantMessageId: `tool-only-round-${index}`,
    sequence: index, contentOffset: 0, contentOffsetExplicit: true }],
}));
const toolOnlySnapshot = JSON.stringify(toolOnlyRounds);
const compactLive = coalesceAssistantTranscript(toolOnlyRounds);
assert.equal(compactLive.length, 1, 'One hundred tool-only rounds form one presentation group');
assert.equal(compactLive[0].toolExecutions.length, 100);
assert.equal(JSON.stringify(toolOnlyRounds), toolOnlySnapshot, 'Presentation grouping never rewrites runtime message ownership');
assert.equal(compactLive[0].toolExecutions[99].assistantMessageId, 'tool-only-round-99');
const narrationBoundary = { id: 'new-narration', role: 'assistant', turnId: 'compact-live', content: '下一段说明' };
const afterNarration = coalesceAssistantTranscript([...toolOnlyRounds.slice(0, 50), narrationBoundary, ...toolOnlyRounds.slice(50)]);
assert.equal(afterNarration.length, 2);
assert.equal(afterNarration[0].toolExecutions.length, 50);
assert.equal(afterNarration[1].toolExecutions.length, 50);
assert.ok(afterNarration[1].toolExecutions.every(tool => tool.contentOffset === narrationBoundary.content.length && tool.contentOffsetExplicit));
const guidanceBoundary = coalesceAssistantTranscript([
  { ...toolOnlyRounds[0], metadata: { segment_boundary: 'turn_guidance' } }, toolOnlyRounds[1],
]);
assert.equal(guidanceBoundary.length, 2, 'Queued user guidance cannot be crossed by a tool-only group');
const beforeFollowUp = [...toolOnlyRounds.slice(0, -1), {
  ...toolOnlyRounds.at(-1), metadata: { segment_boundary: 'turn_guidance' },
}];
const sealedTools = coalesceAssistantTranscript(beforeFollowUp);
assert.equal(sealedTools.length, 1, 'The last wait belongs with earlier tools before the follow-up');
assert.deepEqual(Array.from(sealedTools[0].toolExecutions, tool => tool.id),
  toolOnlyRounds.map(round => round.toolExecutions[0].id), 'Every execution stays in order');
const repeatedFollowUps = coalesceAssistantTranscript(toolOnlyRounds.map((round, index) =>
  index === 48 || index === 98 ? { ...round, metadata: { sealedByClientMessageId: 'guide-' + index } } : round));
assert.deepEqual(Array.from(repeatedFollowUps, message => message.toolExecutions.length), [49, 50, 1],
  'Even a boundary inside a merged group separates the next set of tools');
assert.equal(JSON.stringify(toolOnlyRounds), toolOnlySnapshot);
const sameMessageTextBoundary = { ...narrationBoundary, content: '前文\n\n新的说明',
  toolExecutions: [{ ...baseTool, contentOffset: 2, contentOffsetExplicit: true }] };
const afterTrailingText = coalesceAssistantTranscript([sameMessageTextBoundary, toolOnlyRounds[0]]);
assert.equal(afterTrailingText[0].toolExecutions[0].contentOffset, 2);
assert.equal(afterTrailingText[0].toolExecutions[1].contentOffset, sameMessageTextBoundary.content.length, 'New tools cannot be pulled back across trailing assistant text');
const lateNarration = { ...narrationBoundary, toolExecutions: [
  { ...toolOnlyRounds[1].toolExecutions[0], contentOffset: 0, contentOffsetExplicit: true },
  { ...toolOnlyRounds[2].toolExecutions[0], contentOffset: narrationBoundary.content.length, contentOffsetExplicit: true },
] };
const withLateNarration = coalesceAssistantTranscript([toolOnlyRounds[0], lateNarration]);
assert.deepEqual(Array.from(withLateNarration[0].toolExecutions, tool => tool.id), ['compact-tool-0', 'compact-tool-1'],
  'Text arriving after an explicit leading Tool cannot pull that Tool out of its existing package');
assert.deepEqual(Array.from(withLateNarration[1].toolExecutions, tool => tool.id), ['compact-tool-2']);
assert.equal(lateNarration.toolExecutions.length, 2, 'Leading-Tool grouping is renderer-only');

const detailedWorkspaceExecution = {
  ...baseTool,
  id: 'tool-workspace-detail',
  name: 'edit_file',
  turnId: 'turn-workspace-detail',
  sequence: 3,
  metadata: {
    workspaceChanges: [{
      change_id: 'change-workspace-detail',
      path: 'src/detail.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      metadata: { diff: '@@ -1,1 +1,1 @@\n-before\n+after' },
    }],
  },
};
const upgradedWorkspaceDetails = attachHistoryToolExecutions([
  { id: 'user-workspace-detail', role: 'user', content: '修改文件', turnId: 'turn-workspace-detail' },
  {
    id: 'assistant-workspace-detail',
    role: 'assistant',
    content: '正在修改。',
    turnId: 'turn-workspace-detail',
    metadata: { toolCalls: [{ id: 'tool-workspace-detail', name: 'edit_file' }] },
    toolExecutions: [{
      ...baseTool,
      id: 'tool-workspace-detail',
      name: 'edit_file',
      turnId: 'turn-workspace-detail',
      sequence: 3,
      metadata: {
        workspaceChangeDetailsDeferred: true,
        workspaceChanges: [{
          change_id: 'change-workspace-detail',
          path: 'src/detail.ts',
          status: 'modified',
          additions: 1,
          deletions: 1,
          detailAvailable: true,
        }],
      },
    }],
  },
  {
    id: 'assistant-workspace-final',
    role: 'assistant',
    content: '完成。',
    turnId: 'turn-workspace-detail',
  },
], [detailedWorkspaceExecution]);
assert.equal(
  upgradedWorkspaceDetails[1].toolExecutions.length,
  1,
  'Full Workspace Change details must replace the summary without creating a duplicate.',
);
assert.equal(
  upgradedWorkspaceDetails[1].toolExecutions[0].metadata.workspaceChanges[0].metadata.diff,
  '@@ -1,1 +1,1 @@\n-before\n+after',
  'A historical diff must stay on the assistant segment that issued the Tool call.',
);
assert.equal(
  upgradedWorkspaceDetails[2].toolExecutions,
  undefined,
  'Full details must not be detached onto the final assistant segment.',
);

const historyProjectionPath = path.join(
  process.cwd(),
  'src',
  'features',
  'chat',
  'workSummaryHistory.ts',
);
const { groupWorkSummaryHistoryByTurn, historyTurnLabel } = await loadChatTranscript({
  source: `export * from ${JSON.stringify(historyProjectionPath)};`,
});
const persistedGroups = groupWorkSummaryHistoryByTurn(toolCallAttached);
assert.equal(persistedGroups.length, 1, 'Raw persisted assistant rounds must be replayable.');
assert.equal(persistedGroups[0].turnId, 'turn-tool-call');
assert.equal(persistedGroups[0].history.length, 1);
assert.equal(persistedGroups[0].history[0].id, 'assistant-tool-call');
assert.equal(persistedGroups[0].toolCount, 1);
assert.equal(persistedGroups[0].prompt, '读取文件');
assert.equal(
  historyTurnLabel(persistedGroups[0], 'zh'),
  '读取文件',
  'History navigation must use the user instruction instead of a numeric Turn label.',
);

const collapsedGroups = groupWorkSummaryHistoryByTurn([
  { id: 'user-collapsed', role: 'user', content: '检查项目', turnId: 'turn-collapsed' },
  {
    id: 'assistant-collapsed-final',
    role: 'assistant',
    content: '完成。',
    turnId: 'turn-collapsed',
    loopHistory: [{
      id: 'assistant-collapsed-process',
      role: 'assistant',
      content: '正在检查。',
      turnId: 'turn-collapsed',
    }],
  },
]);
assert.equal(collapsedGroups.length, 1, 'Live collapsed loop history must remain supported.');
assert.equal(collapsedGroups[0].history.length, 1);
assert.equal(collapsedGroups[0].history[0].id, 'assistant-collapsed-process');

const guidedGroups = groupWorkSummaryHistoryByTurn([
  { id: 'archived-check', role: 'user', content: 'Hidden', turnId: 'turn-guided', metadata: { runtime_user_label: 'goal_self_check' } },
  { id: 'user-original', role: 'user', content: '检查并修复项目', turnId: 'turn-guided' },
  {
    id: 'user-guidance',
    role: 'user',
    content: '再检查测试',
    turnId: 'turn-guided',
    metadata: { name: 'turn_guidance' },
  },
  {
    id: 'assistant-guided-process',
    role: 'assistant',
    content: '正在处理。',
    turnId: 'turn-guided',
  },
  {
    id: 'assistant-guided-final',
    role: 'assistant',
    content: '完成。',
    turnId: 'turn-guided',
  },
]);
assert.equal(guidedGroups[0].prompt, '检查并修复项目');

const apiSource = readSourceFile(
  path.join(process.cwd(), 'src', 'backend', 'api.ts'),
  'utf8',
);
assert.match(apiSource, /runtime\.client\.listTurnToolExecutions\(\s*\{/);
assert.match(
  apiSource,
  /runtime\.client\.listTurnContextCompactions\(\{[\s\S]*?contextCompactionPresentationExecutions\(compactionEvents\)/,
  'Session replay must restore durable context-maintenance rows.',
);
assert.match(apiSource, /messages:\s*attachHistoryToolExecutions\(messages, toolExecutions\)/);
assert.match(apiSource, /const superseded = new Set\(snapshot\.supersededMessageIds\)/);
assert.match(apiSource, /const excludedSuperseded = options\.includeSuperseded === false/);
assert.match(apiSource, /markRuntimeSupersededMessages\(projected, superseded\)/);
assert.match(
  apiSource,
  /\{ status: turn\.status \}/,
  'Persisted Runtime Turn status must be projected without a compatibility alias.',
);
assert.doesNotMatch(apiSource, /assistantDisplayTurnStatus/);
assert.match(
  readSourceFile(path.join(process.cwd(), 'src', 'backend', 'runtimeSessionMessageProjection.ts'), 'utf8'),
  /turn\.messages\.filter\(message =>[\s\S]*?!isInternalSessionMessage\(message\)/,
  'Internal model-only messages must not enter the visible conversation transcript.',
);

const visibilitySource = readSourceFile(
  path.join(process.cwd(), 'src', 'backend', 'runtimeMessageVisibility.ts'),
  'utf8',
);
const visibilityTranspiled = ts.transpileModule(visibilitySource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const visibilityModule = { exports: {} };
vm.runInNewContext(visibilityTranspiled.outputText, {
  require: name => { assert.equal(name, '@cardbush/bush-protocol'); return { isInternalSessionMessage }; },
  module: visibilityModule,
  exports: visibilityModule.exports,
  Set,
  Boolean,
});
const { isInternalRuntimeMessage } = visibilityModule.exports;
const sessionMessage = (message) => ({
  messageId: 'message',
  turnId: 'turn',
  turnSequence: 1,
  messageIndex: 0,
  createdAt: '2026-08-30T00:00:00.000Z',
  message,
});
assert.equal(isInternalRuntimeMessage(sessionMessage({role:'user',name:'subagent_result',content:'child result'})), true,
  'Persisted subagent returns are model context, including older rows without visibility.');
assert.equal(isInternalRuntimeMessage(sessionMessage({role:'user',content:'<subagent_result>quoted by the user</subagent_result>'})), false,
  'User-authored examples must not be hidden by matching XML text.');
assert.equal(
  isInternalRuntimeMessage(sessionMessage({
    role: 'user',
    content: 'model-only image follow-up',
    name: 'tool_image_observation',
    visibility: 'internal',
  })),
  true,
);
assert.equal(
  isInternalRuntimeMessage(sessionMessage({
    role: 'user',
    content: 'legacy model-only image follow-up',
    name: 'tool_image_observation',
  })),
  true,
  'Already persisted image follow-ups must also be hidden.',
);
assert.equal(
  isInternalRuntimeMessage(sessionMessage({
    role: 'user',
    content: 'real user guidance',
    name: 'turn_guidance',
  })),
  false,
  'User-authored turn guidance must remain visible.',
);

const bubbleSource = readSourceFile(
  path.join(process.cwd(), 'src', 'features', 'chatMessages', 'MessageBubble.tsx'),
  'utf8',
);
const appSource = readAppViewSources();
assert.match(
  appSource,
  /changeReportsFromMessages\(\s*normalizeChatMessagesForDisplay\(messages\),\s*new Set\(recentReviewTurns\(messages\)\.map\(turn => turn\.id\)\),?\s*\)/m,
  'Review availability must use the normalized transcript and retain only the recent review turns.',
);
assert.match(
  appSource,
  /data-inspector-toggle\s+(?:data-shortcut="[^"]+"\s+)?onClick=\{\(\) => onToggleInspector\(\)\}/,
  'The top-bar sidebar button must not forward its React click event into the review opener.',
);
assert.match(
  appSource,
  /typeof filePath === 'string' \? filePath\.trim\(\) : ''/,
  'The review opener must reject non-string event payloads at its boundary.',
);
const chatHookSource = readSourceFile(
  path.join(process.cwd(), 'src', 'hooks', 'useCardbushChat.ts'),
  'utf8',
);
const transcript = await loadChatTranscript();
const compactChange = { id: 'edit-1', summary: 'edited file', contentOffset: 3 };
const fullChange = {
  ...compactChange, assistantMessageId: 'segment-1',
  output: 'full diff', sequence: 1, metadata: {},
};
const upgradedChange = transcript.mergeWorkspaceChangeExecutions([
  { id: 'segment-1', role: 'assistant', content: 'edit', toolExecutions: [compactChange] },
  { id: 'segment-2', role: 'assistant', content: 'done' },
], [fullChange]);
assert.equal(upgradedChange[0].toolExecutions.length, 1);
assert.equal(upgradedChange[0].toolExecutions[0].output, 'full diff',
  'Historical Workspace Change details must upgrade the original Tool-call segment.');
assert.equal(upgradedChange[1].toolExecutions, undefined);
const stylesSource = readSourceFile(path.join(process.cwd(), 'src', 'styles', 'app.css'), 'utf8');
assert.match(
  bubbleSource,
  /<AssistantLoopHistoryBlock[\s\S]*?active=\{isActiveAssistantTurn\}/,
  'Archived execution segments must inherit the active Turn state so they cannot expose stale revert controls mid-loop',
);
assert.match(
  appSource,
  /const openActiveConversationChangeReview = useCallback\(\(filePath\?: string\) => \{\s*if \(!chat\.activeConversationId\) return;\s*openChangeReviewInspector\(chat\.activeConversationId, typeof filePath === 'string' \? filePath\.trim\(\) : ''\);[\s\S]*?onOpenChangeReview=\{openActiveConversationChangeReview\}/,
  'Chat must receive the review action guarded by the active conversation and scoped to its file',
);
assert.match(
  appSource,
  /<TurnChangeSummary\s+summary=\{currentTurnChangeSummary\}[\s\S]*?onOpen=\{filePath => onOpenChangeReview\(filePath, activeTurnId\)\}/,
  'The current turn change summary must forward the selected file and turn to the guarded review action',
);
assert.match(
  readSourceFile(path.resolve('src/shared/localPaths.ts'), 'utf8'),
  /function resolveChangedFilePath[\s\S]*?isAbsoluteLocalPath\(path\)/,
  'Relative change paths must resolve against the active workspace',
);
assert.match(
  bubbleSource,
  /function assistantTurnCompletedAt[\s\S]*?message\.createdAt,[\s\S]*?\]\);/,
);
assert.match(
  bubbleSource,
  /function visibleTopLevelToolExecutions\([\s\S]*?return visible \? executions : \[\];[\s\S]*?\n}/,
);
assert.doesNotMatch(
  bubbleSource,
  /if \(active \|\| loopHistory\.length === 0\)/,
);
assert.doesNotMatch(
  chatHookSource,
  /fetch(?:Session)?Messages\([^,\n)]+\)(?:\.catch|;|,)/,
  'Every history load must request superseded assistant process segments',
);
assert.match(
  chatHookSource,
  /includeSuperseded:\s*true/,
  'History loads must include intermediate assistant process segments',
);
const legacyCollapsed = transcript.collapseIntermediateAssistantSegments([
  { id: 'old-segment', role: 'assistant', content: 'work', turnId: 'legacy-turn', status: 'streaming' },
  { id: 'final-segment', role: 'assistant', content: 'done', turnId: 'legacy-turn', status: 'completed' },
]);
assert.equal(legacyCollapsed.length, 1,
  'Missing assistant segment metadata must not leak process messages into the final answer area');
assert.equal(legacyCollapsed[0].id, 'final-segment');
assert.equal(legacyCollapsed[0].loopHistory[0].id, 'old-segment',
  'Every non-final assistant message in the same turn must be archived as processed history even without segment metadata');
assert.match(
  stylesSource,
  /\.app \.assistant-completed-summary:active(?:\s*,[^{}]+)?\s*\{\s*transform:\s*none;/,
  'The full-width processed disclosure must not inherit the global button press scale',
);
assert.match(
  stylesSource,
  /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.assistant-thinking-model\.fallback svg,[\s\S]*?\.composer-runtime-screen\.running \.runtime-screen-line\.processing > svg[\s\S]*?animation-iteration-count:\s*infinite !important;/,
  'Functional execution spinners must remain visibly active when the OS reduces motion',
);

const disclosureSource = readSourceFile(
  path.join(
    process.cwd(),
    'src',
    'features',
    'tools',
    'toolExecutionDisclosure.ts',
  ),
  'utf8',
);
const disclosureTranspiled = ts.transpileModule(disclosureSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const disclosureModule = { exports: {} };
vm.runInNewContext(disclosureTranspiled.outputText, {
  module: disclosureModule,
  exports: disclosureModule.exports,
  Date,
  JSON,
  Object,
  Number,
});
const {
  defaultToolExecutionExpanded,
  readToolExecutionDisclosure,
  toolExecutionDisclosureId,
  toolExecutionDisclosureStorageKey,
  writeToolExecutionDisclosure,
} = disclosureModule.exports;
assert.equal(defaultToolExecutionExpanded(false, undefined), false);
assert.equal(defaultToolExecutionExpanded(true, undefined), false);
assert.equal(defaultToolExecutionExpanded(false, false), false);
const disclosureId = toolExecutionDisclosureId(
  {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    conversationId: 'session-1',
    turnId: 'turn-1',
  },
  [{ id: 'tool-1', contentOffset: 12 }],
);
const storageValues = new Map();
const storage = {
  getItem(key) {
    return storageValues.get(key) ?? null;
  },
  setItem(key, value) {
    storageValues.set(key, value);
  },
};
assert.equal(readToolExecutionDisclosure(storage, disclosureId), undefined);
writeToolExecutionDisclosure(storage, disclosureId, false);
assert.equal(readToolExecutionDisclosure(storage, disclosureId), false);
assert.ok(storageValues.has(toolExecutionDisclosureStorageKey));

const toolBlockSource = readSourceFile(
  path.join(
    process.cwd(),
    'src',
    'features',
    'tools',
    'ToolExecutionBlock.tsx',
  ),
  'utf8',
);
const toolStateModule = await loadChatTranscript({ source: `export * from ${JSON.stringify(
  path.join(process.cwd(), 'src', 'features', 'tools', 'toolExecutionState.ts'),
)};` });
const {
  activeToolStatusLabel,
  isToolRunning,
  runningToolLabel,
} = toolStateModule;
const awaitingPermissionTool = {
  ...baseTool,
  id: 'tool-awaiting-permission',
  state: 'awaiting_permission',
  success: false,
};
assert.equal(isToolRunning(awaitingPermissionTool), true);
assert.equal(activeToolStatusLabel(awaitingPermissionTool, 'zh'), '等待授权');
assert.equal(
  runningToolLabel([awaitingPermissionTool], 'zh'),
  '读取文件 · 等待授权',
);
assert.equal(
  activeToolStatusLabel({ ...awaitingPermissionTool, state: 'queued' }, 'zh'),
  '排队中',
);
assert.equal(
  isToolRunning({ ...awaitingPermissionTool, state: 'cancelled' }),
  false,
);

const pendingQueueSource = readSourceFile(
  path.join(
    process.cwd(),
    'src',
    'features',
    'interactions',
    'pendingInteractionQueue.ts',
  ),
  'utf8',
);
const pendingQueueTranspiled = ts.transpileModule(pendingQueueSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const pendingQueueModule = { exports: {} };
vm.runInNewContext(pendingQueueTranspiled.outputText, {
  module: pendingQueueModule,
  exports: pendingQueueModule.exports,
});
const { keepFirstPendingInteraction } = pendingQueueModule.exports;
const firstPermission = { id: 'permission-a', sessionId: 'session-a', raw: {} };
const secondPermission = { id: 'permission-b', sessionId: 'session-a', raw: {} };
assert.equal(
  keepFirstPendingInteraction(null, firstPermission, 'session-a').id,
  'permission-a',
);
assert.equal(
  keepFirstPendingInteraction(firstPermission, secondPermission, 'session-a').id,
  'permission-a',
  'Parallel permissions must not replace the request already visible to the user.',
);
assert.equal(
  keepFirstPendingInteraction(
    firstPermission,
    { id: 'permission-background', sessionId: 'session-b', raw: {} },
    'session-a',
  ).id,
  'permission-a',
  'A background session permission must not replace the active session dialog.',
);

const runtimeChatSource = readSourceFile(
  path.join(process.cwd(), 'src', 'backend', 'runtimeChat.ts'),
  'utf8',
);
assert.match(
  runtimeChatSource,
  /case 'permission_requested':[\s\S]*?state: 'awaiting_permission'/,
  'A permission request must project an explicit waiting state for its tool.',
);
assert.match(
  runtimeChatSource,
  /case 'tool_returned':[\s\S]*?const terminalExecution = toolLifecycle\(event\);[\s\S]*?onToolExecution\?\.\(terminalExecution\);[\s\S]*?loadToolExecutionWithTimeout/,
  'A terminal Tool event must settle the UI before optional record enrichment.',
);
assert.match(
  runtimeChatSource,
  /function loadToolExecutionWithTimeout[\s\S]*?timeoutMs = 5_000/,
  'Tool record enrichment must have a bounded local timeout.',
);
assert.match(
  runtimeChatSource,
  /case 'context_compaction_started':[\s\S]*?case 'context_compaction_completed':[\s\S]*?contextCompactionPresentationExecution\(event, current\)[\s\S]*?onToolExecution\?\.\(execution\)/,
  'Context maintenance lifecycle must reach the live transcript through the shared execution-row boundary.',
);
assert.match(
  chatHookSource,
  /setPendingInteraction\(\(current\) => keepFirstPendingInteraction\(/,
  'Runtime permission events must preserve the first visible permission.',
);
assert.match(
  chatHookSource,
  /const nextInteraction = await fetchPendingInteraction\(sessionId\)/,
  'Answering one permission must immediately advance to the next pending request.',
);
assert.match(
  chatHookSource,
  /onDone: \(terminal\) => \{[\s\S]{0,120}?setPendingInteraction\(\(current\) =>\s*current\?\.sessionId === sessionId \? null : current,/,
  'A terminal Turn must remove its obsolete permission card.',
);
const chatHookAst = ts.createSourceFile('useCardbushChat.ts', chatHookSource, ts.ScriptTarget.Latest, true);
const terminalCallbacks = [];
function findTerminalCallbacks(node) {
  if (ts.isPropertyAssignment(node) && node.name.getText(chatHookAst) === 'onDone' && ts.isArrowFunction(node.initializer)) {
    terminalCallbacks.push(node.initializer.body.getText(chatHookAst));
  }
  ts.forEachChild(node, findTerminalCallbacks);
}
findTerminalCallbacks(chatHookAst);
assert.equal(terminalCallbacks.length, 3, 'All three Runtime stream paths retain a canonical done callback.');
for (const callback of terminalCallbacks) {
  assert.match(callback, /clearConnectionRecovery\([^)]*\);\s*markSessionDone\(/,
    'Every done callback must clear recovery and finish the sidebar processing marker, even after checkpoint cleanup.');
}
const toolLogoSource = readSourceFile(
  path.join(process.cwd(), 'src', 'features', 'tools', 'ToolLogo.tsx'),
  'utf8',
);
const styleSource = readSourceFile(
  path.join(process.cwd(), 'src', 'styles', 'app.css'),
  'utf8',
);
assert.match(toolBlockSource, /uiText\(language\)\('toolExecutionBlock.executionHistory', \{ runSummary, status \}\)/);
assertUiMessage(toolBlockSource, 'toolExecutionBlock.executionHistory', {
  zh: '历史执行记录 · Build · Done', en: 'Execution history · Build · Done',
}, { runSummary: 'Build', status: 'Done' });
assert.match(
  toolBlockSource,
  /historyLabel = !active[\s\S]*?historyLabel && !running/,
  'Execution activity and historical labeling must remain independent presentation facts.',
);
assertUiMessage(toolBlockSource, 'toolExecutionBlock.compactingContext', { zh: '正在压缩上下文', en: 'Compacting context' });
assertUiMessage(toolBlockSource, 'toolExecutionBlock.contextCompacted', { zh: '已压缩上下文', en: 'Context compacted' });
assert.match(
  bubbleSource,
  /previous\.offset === offset/,
  'Adjacent operations at the same narration boundary share one disclosure.',
);
assert.match(toolBlockSource, /isContextCompactionPresentationExecution\(execution\) \? \([\s\S]*?<RuntimeContextCompactionDetail/,
  'A mixed execution package preserves dedicated context-maintenance details.');
assertUiMessage(toolBlockSource, 'toolExecutionBlock.convertedIntoResumableFactsTheOriginalConversation', {
  zh: '已将fixture转换为可续跑的事实摘要；原始会话与工具记录保持不变。',
  en: 'Converted fixture into resumable facts; the original conversation and Tool history remain unchanged.',
}, { scope: 'fixture' });
assert.match(
  bubbleSource,
  /return presentTranscript\(transcript\)/,
  'Live and stopped Turns use the same compact narration groups.',
);
assert.match(
  bubbleSource,
  /const renderActiveTranscript = showActiveProcess \|\| activeTranscriptMessages\.length > 0;/,
  'A stopped transcript that compacts to one group must still render that merged group.',
);
assert.match(
  bubbleSource,
  /<AssistantActiveTranscript[\s\S]*?function AssistantActiveTranscript[\s\S]*?historyLabel=\{false\}/,
  'The live-style transcript must not relabel stopped execution groups as history.',
);
assert.match(toolBlockSource, /writeToolExecutionDisclosure\(browserStorage\(\), disclosureId, next\)/);
assert.match(
  toolBlockSource,
  /onRevert=\{active \|\| !canRevertWorkspace\s*\? undefined\s*:\s*\(\) => onRevertChangeReport/,
  'Workspace-change cards must keep diff viewing available but omit revert while active or outside the retained window',
);
assert.ok(
  (toolBlockSource.match(/<ToolLogo /g) ?? []).length >= 2,
  'Tool and Runtime-maintenance rows must use the shared Tool logo renderer',
);
assert.match(toolLogoSource, /normalized\.startsWith\('mcp__'\)/);
const { toolProp, pixelToolArt } = await loadChatTranscript({ source: `export * from ${JSON.stringify(path.resolve('src/features/tools/pixelToolArt.ts'))};` });
assert.match(toolLogoSource, /builtinToolProp\(normalized\)/);
assert.equal(toolProp('read_file'), 'page');
assert.equal(toolProp('subagent'), 'team');
assert.equal(toolProp('mcp__browser_use__navigate_page'), 'globe');
assert.equal(toolProp('mcp__cardbush_apps__computer_use'), 'screen');
assert.equal(toolProp('mcp__external__action'), 'plug');
assert.equal(toolProp('unknown'), 'wrench');
assert.notEqual(pixelToolArt.page, pixelToolArt.team);
assert.match(
  styleSource,
  /\.assistant-thinking-model \{[\s\S]*?background: transparent;[\s\S]*?border: 0;[\s\S]*?box-shadow: none;/,
);
assert.match(
  styleSource,
  /\.tool-logo \{[\s\S]*?background: transparent;[\s\S]*?border: 0;/,
);
assert.match(
  bubbleSource,
  /<AssistantCompletedDisclosure[\s\S]*?\{assistantBody\}[\s\S]*?<\/AssistantCompletedDisclosure>/,
);
assert.match(
  bubbleSource,
  /transcriptOnlyRound \? \([\s\S]*?assistantBody[\s\S]*?\) : showFinalAnswer/,
  'Turn-guidance interruption segments must stay visible instead of entering the processed disclosure',
);
assert.match(
  bubbleSource,
  /isActiveAssistantTurn \|\|[\s\S]*?transcriptOnlyRound \|\|[\s\S]*?preserveTerminalExecutionRecord/,
  'Visible guidance segments must retain their inline tool execution order',
);
assert.match(
  bubbleSource,
  /showFinalAnswer \? \([\s\S]*?<AssistantRunHeader[\s\S]*?\{showFinalAnswer && finalAnswerBody\}/,
  'The terminal turn keeps its processed header before the authored final explanation',
);
assert.match(bubbleSource, /status === 'completed'/);
assert.doesNotMatch(bubbleSource, /status === 'complete'/);
assert.equal(transcript.isAssistantFinalTranscript({ role: 'assistant', status: 'completed' }), true);
assert.equal(transcript.isAssistantFinalTranscript({ role: 'assistant', status: 'complete' }), false);
assert.doesNotMatch(
  bubbleSource,
  /finalProcessBody/,
  'Loop details must move to the work summary after the terminal turn',
);
assert.match(
  bubbleSource,
  /function AssistantCompletedDisclosure[\s\S]*?aria-expanded=\{expanded\}[\s\S]*?assistant-completed-content/,
  'Completed assistant content must be controlled by the processed disclosure',
);
assert.doesNotMatch(
  bubbleSource,
  /assistant-loop-history-summary[\s\S]{0,240}aria-expanded/,
  'Process messages inside the processed disclosure must not require a second expansion',
);
assert.match(
  bubbleSource,
  /function AssistantCompletedDisclosure[\s\S]*?preserveScrollPositionForToggle\(blockRef\.current,[\s\S]*?setExpanded\(opening\)/,
  'Opening and closing processed content must use the same stable anchor update',
);
assert.doesNotMatch(
  bubbleSource,
  /revealCompletedDisclosureAboveComposer|requestAnimationFrame\(\(\) => \{\s*window\.requestAnimationFrame/,
  'Processed content must not schedule a delayed second scroll after clicking',
);
const preserveScrollSource = readSourceFile(
  path.join(process.cwd(), 'src', 'features', 'preserveScrollPosition.ts'),
  'utf8',
);
assert.doesNotMatch(
  preserveScrollSource,
  /frame\s*<\s*12|requestAnimationFrame\(restore\)/,
  'Disclosure anchoring must not fight browser clamping across repeated frames',
);
assert.match(
  preserveScrollSource,
  /flushSync\(update\)[\s\S]*?scroller\.scrollTop = Math\.max[\s\S]*?requestAnimationFrame\(\(\) => \{[\s\S]*?delete scroller\.dataset\.cardbushPreserveScroll/,
  'Disclosure anchoring must perform one synchronous correction and only clean up later',
);

const changeReportSource = readSourceFile(
  path.join(process.cwd(), 'src', 'features', 'tools', 'toolChangeReports.ts'),
  'utf8',
);
const changeReportTranspiled = ts.transpileModule(changeReportSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const changeReportModule = { exports: {} };
vm.runInNewContext(changeReportTranspiled.outputText, {
  module: changeReportModule,
  exports: changeReportModule.exports,
  require: () => ({
    displayToolName: (value) => value,
    isToolRunning: () => false,
  }),
  Map,
  Set,
  Number,
});
const {
  changeReportsFromMessages,
  groupChangeReportsByTurn,
  hydrateConversationChangeReport,
} = changeReportModule.exports;
const changeExecution = (id, pathValue) => ({
  id,
  name: 'apply_patch',
  state: 'completed',
  summary: '',
  output: '',
  success: true,
  durationMs: 10,
  createdAt: '2026-08-15T08:00:00Z',
  contentOffset: 0,
  metadata: {
    kind: 'file_change',
    files: [{ path: pathValue, additions: 1, deletions: 0, diff: '+changed' }],
  },
});
// Reading a repository diff is not a mutation (the reported SSH regression).
for (const output of ['75 files changed, 842 insertions(+), 577 deletions(-)', 'diff --git a/read.txt b/read.txt\n--- a/read.txt\n+++ b/read.txt\n@@ -1 +1 @@\n-old\n+new']) {
  for (const name of ['terminal_exec', 'read_file', 'search_file_content', 'read_archived_tool_result']) {
    const execution = { ...changeExecution('read-only', ''), name, output, metadata: { workspaceChanges: [] } };
    assert.equal(changeReportModule.exports.toolChangeReportFromExecutions([execution]), null);
  }
}
const sshReport = changeReportModule.exports.toolChangeReportFromExecutions([
  ...['ssh://connection/work/File.ts', 'ssh://connection/work/file.ts'].map((path, index) => ({
    ...changeExecution('ssh-' + index, path), name: 'edit_file', metadata: { workspaceChanges: [
      { path, additions: 1, deletions: 1, metadata: { diff: '@@ -1 +1 @@\n-old\n+new', revertSupported: false } },
    ] },
  })),
]);
assert.equal(sshReport.fileCount, 2, 'remote paths preserve case');
assert.equal(sshReport.revertSupported, false);
assert.equal(sshReport.files[0].lines.length, 3);

const reviewReports = changeReportsFromMessages([
  { id: 'user-a', role: 'user', content: '第一轮', turnId: 'turn-a' },
  {
    id: 'assistant-a',
    role: 'assistant',
    content: '',
    turnId: 'turn-a',
    toolExecutions: [changeExecution('change-a', 'src/style.css')],
  },
  { id: 'user-b', role: 'user', content: '第二轮', turnId: 'turn-b' },
  {
    id: 'assistant-b1',
    role: 'assistant',
    content: '',
    turnId: 'turn-b',
    toolExecutions: [changeExecution('change-b1', 'src/style.css')],
  },
  {
    id: 'assistant-b2',
    role: 'assistant',
    content: '',
    turnId: 'turn-b',
    toolExecutions: [changeExecution('change-b2', 'SRC\\STYLE.CSS')],
  },
]);
assert.equal(reviewReports[0].userPrompt, '第一轮');
assert.equal(reviewReports[1].userPrompt, '第二轮');
const runtimeWorkspaceReports = changeReportsFromMessages([
  { id: 'user-runtime', role: 'user', content: '修改 Runtime 文件', turnId: 'turn-runtime' },
  {
    id: 'assistant-runtime',
    role: 'assistant',
    content: '',
    turnId: 'turn-runtime',
    toolExecutions: [{
      id: 'runtime-change',
      name: 'edit_file',
      state: 'completed',
      summary: 'edit_file',
      output: '{"path":"src/runtime.ts"}',
      success: true,
      durationMs: 10,
      createdAt: '2026-08-15T08:00:00Z',
      contentOffset: 0,
      metadata: {
        workspaceChanges: [{
          change_id: 'change-runtime',
          path: 'src/runtime.ts',
          status: 'modified',
          additions: 1,
          deletions: 1,
          metadata: { diff: '@@ -1,1 +1,1 @@\n-before\n+after' },
        }],
      },
    }],
  },
]);
assert.equal(runtimeWorkspaceReports.length, 1, 'Native Runtime workspace_changes must reach review');
assert.equal(runtimeWorkspaceReports[0].files[0].path, 'src/runtime.ts');
assert.equal(runtimeWorkspaceReports[0].additions, 1);
assert.equal(runtimeWorkspaceReports[0].deletions, 1);
const deferredWorkspaceReports = changeReportsFromMessages([
  { id: 'user-deferred', role: 'user', content: '继续修改', turnId: 'turn-deferred' },
  {
    id: 'assistant-deferred',
    role: 'assistant',
    content: '',
    turnId: 'turn-deferred',
    toolExecutions: [{
      id: 'runtime-deferred-target',
      name: 'edit_file',
      state: 'completed',
      summary: 'edit_file',
      output: '',
      success: true,
      durationMs: 10,
      createdAt: '2026-08-15T08:00:00Z',
      contentOffset: 0,
      metadata: {
        workspaceChangeDetailsDeferred: true,
        workspaceChanges: [{
          change_id: 'change-deferred-target',
          path: 'src/repeated.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          detailAvailable: true,
        }],
      },
    }],
  },
]);
assert.deepEqual(
  Array.from(deferredWorkspaceReports[0].executionIds),
  ['runtime-deferred-target'],
  'Review summaries must retain their exact Tool execution identity for lazy hydration.',
);
assert.equal(deferredWorkspaceReports[0].detailsDeferred, true);
assert.equal(deferredWorkspaceReports[0].files[0].lines.length, 0);
const hydratedDeferredReport = hydrateConversationChangeReport(
  deferredWorkspaceReports[0],
  [
    {
      id: 'runtime-deferred-other',
      name: 'edit_file',
      state: 'completed',
      summary: 'edit_file',
      output: '',
      success: true,
      durationMs: 10,
      createdAt: '2026-08-15T08:00:01Z',
      contentOffset: 0,
      metadata: {
        workspaceChanges: [{
          change_id: 'change-deferred-other',
          path: 'src/repeated.ts',
          status: 'modified',
          additions: 9,
          deletions: 9,
          metadata: { diff: '@@ -1,1 +1,1 @@\n-wrong\n+also-wrong' },
        }],
      },
    },
    {
      id: 'runtime-deferred-target',
      name: 'edit_file',
      state: 'completed',
      summary: 'edit_file',
      output: '',
      success: true,
      durationMs: 10,
      createdAt: '2026-08-15T08:00:00Z',
      contentOffset: 0,
      metadata: {
        workspaceChanges: [{
          change_id: 'change-deferred-target',
          path: 'src/repeated.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          metadata: { diff: '@@ -1,1 +1,2 @@\n stable\n+target' },
        }],
      },
    },
  ],
);
assert.equal(hydratedDeferredReport.files[0].additions, 1);
assert.equal(hydratedDeferredReport.files[0].deletions, 0);
assert.match(hydratedDeferredReport.files[0].diff, /\+target/);
assert.doesNotMatch(
  hydratedDeferredReport.files[0].diff,
  /wrong/,
  'Repeated edits of one path must hydrate the selected execution, not a neighboring revision.',
);
const reviewGroups = groupChangeReportsByTurn(reviewReports);
assert.equal(reviewGroups.length, 2, 'Change history must group reports by conversation turn');
assert.equal(reviewGroups[0].id, 'turn:turn-b', 'The latest turn must appear first');
assert.equal(reviewGroups[0].items.length, 2, 'Reports from the same turn stay inside one group');
assert.equal(reviewGroups[0].uniqueFileCount, 1, 'Path casing and separators must not inflate file totals');

const nestedReviewReports = changeReportsFromMessages([
  { id: 'user-nested', role: 'user', content: '嵌套修改', turnId: 'turn-nested' },
  {
    id: 'assistant-final',
    role: 'assistant',
    content: '完成',
    turnId: 'turn-nested',
    loopHistory: [
      {
        id: 'assistant-process',
        role: 'assistant',
        content: '正在修改',
        turnId: 'turn-nested',
        toolExecutions: [changeExecution('change-nested', 'src/nested.css')],
      },
    ],
  },
]);
assert.equal(nestedReviewReports.length, 1, 'Loop-history changes must reach conversation review');
assert.equal(nestedReviewReports[0].files[0].path, 'src/nested.css');

const sidebarReviewSource = readSourceFile(
  path.join(process.cwd(), 'src', 'features', 'sidebar', 'ChatSidebar.tsx'),
  'utf8',
);
assert.match(sidebarReviewSource, /groupChangeReportsByTurn\(resolvedReports\)/);
assert.match(sidebarReviewSource, /<ReviewFileTree rootPath=\{workspaceRoot\}/);
assert.match(sidebarReviewSource, /recentTurns\.map\(\(turn, index\)/);
assert.doesNotMatch(sidebarReviewSource, /change-review-group-toggle/);
assert.match(sidebarReviewSource, /initialFilePath[\s\S]*?setSelectedPath\(initialFilePath\)/);
assert.match(
  sidebarReviewSource,
  /fetchRuntimeTurnToolExecutionDetails\([\s\S]*?hydrateConversationChangeReport\(candidate, details\)/,
  'Review must lazily hydrate a compact historical change even while another Turn is active.',
);
assert.match(
  sidebarReviewSource,
  /detailRetryRevision,[\s\S]*?selectedDetailRequestKey,[\s\S]*?selectedDetailStatus,[\s\S]*?selectedDetailTurnId,[\s\S]*?\]\);/,
  'Review detail loading must track its immutable Runtime request identity and current terminal state.',
);
assert.match(
  sidebarReviewSource,
  /detailRequestsInFlightRef\.current\.has\(selectedDetailRequestKey\)[\s\S]*?detailRequestsInFlightRef\.current\.delete\(selectedDetailRequestKey\)/,
  'StrictMode effect replay must share one in-flight review detail request.',
);
assert.doesNotMatch(
  sidebarReviewSource,
  /let cancelled = false;/,
  'A render-state change must not invalidate an already dispatched detail request.',
);
assert.match(
  sidebarReviewSource,
  /\.catch\(\(\) => \{[\s\S]*?for \(const key of turnDetailKeys\) if \(retainedReportKeysRef\.current\.has\(key\)\) next\.set\(key, 'failed'\)/,
  'Failed detail requests must settle retained reports without reintroducing expired review state.',
);
assert.match(
  sidebarReviewSource,
  /selectedDetailStatus === 'failed'[\s\S]*?onClick=\{retrySelectedDetails\}/,
  'Review detail failures must remain visible and retryable.',
);
assert.match(
  sidebarReviewSource,
  /<FileTypeIcon path=\{selectedPath\} \/>/,
  'The selected review file must use the shared extension-aware file icon',
);
const reviewFileTreeSource = readSourceFile(
  path.join(process.cwd(), 'src', 'features', 'sidebar', 'ReviewFileTree.tsx'),
  'utf8',
);
assert.match(
  reviewFileTreeSource,
  /<FileTypeIcon path=\{row\.path\} \/>/,
  'Review navigation entries must use the shared extension-aware file icon',
);
assert.match(
  sidebarReviewSource,
  /const canRevert = revertAvailable && !revertingChangeId && !!selectedReport && selectedReport\.fileCount > 0 && selectedReport\.revertSupported !== false;/,
  'Revert requires an idle conversation and a selected report with changes.',
);
assert.match(
  sidebarReviewSource,
  /<button className="secondary-button change-review-revert"[^>]*disabled=\{!canRevert\}/,
  'The merged review toolbar keeps the revert button visible but disabled when unavailable.',
);
assert.doesNotMatch(
  sidebarReviewSource,
  /\{(?:revertAvailable|canRevert) &&/,
  'An unavailable revert action must not disappear from the toolbar.',
);
assert.equal(
  (appSource.match(/if \(chat\.processingConversationIds\.has\(conversationId\)\) \{/g) ?? []).length,
  1,
  'Single-set and all-changes mutations share one active-Turn guard for revert and restore',
);
assert.match(
  appSource,
  /revertAvailable=\{!\(writingReview\?\.busy \?\? chat\.processingConversationIds\.has\(\s*displayedReviewConversation\.id/,
  'The review panel must follow the target conversation lifecycle',
);
assert.match(
  appSource,
  /for \(const \[id, reports\] of Object\.entries\(changeReportsByConversation\)\)[\s\S]*?byId\.set\(id, \{\s*id,/,
  'review must remain mountable before a newly created conversation reaches the sidebar list',
);
assert.match(stylesSource, /\.change-review-file-nav\s*\{/);

console.log('history tool association and timestamp contract tests passed');
