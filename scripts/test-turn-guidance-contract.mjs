import { readAppViewSources } from './helpers/app-view-sources.mjs';
import assert from 'node:assert/strict';
import { assertUiMessage } from './helpers/ui-message-contract.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { loadChatTranscript } from './helpers/load-chat-transcript.mjs';

const projectionPath = path.join(
  process.cwd(),
  'src',
  'backend',
  'runtimeSessionMessageProjection.ts',
);
const { projectRuntimeTurnMessages } = await loadChatTranscript({
  source: `export { projectRuntimeTurnMessages } from ${JSON.stringify(projectionPath)};`,
});

const apiSource = fs.readFileSync(
  path.join(process.cwd(), 'src', 'backend', 'api.ts'),
  'utf8',
);
assert.match(apiSource, /runtime\.client\.enqueueGuidance\(\{/);
assert.match(apiSource, /continuationQueued:\s*true/);
assert.doesNotMatch(apiSource, /\/v1\/turns/);
assert.doesNotMatch(apiSource, /BushServerHttpError/);

const hookSource = fs.readFileSync(
  path.join(process.cwd(), 'src', 'hooks', 'useCardbushChat.ts'),
  'utf8',
);
const runtimeChatSource = fs.readFileSync(
  path.join(process.cwd(), 'src', 'backend', 'runtimeChat.ts'),
  'utf8',
);
assert.match(hookSource, /optimisticGuidanceMessage\(/);
assert.match(hookSource, /runtimeErrorCode\(caught\) === 'turn_guidance_closed'/);
assert.match(hookSource, /runtimeErrorCode\(caught\) === 'turn_not_active'/);
assert.doesNotMatch(hookSource, /isBushServerHttpError/);
assert.equal((hookSource.match(/createFrameStreamBuffers\(/g) ?? []).length, 3,
  'foreground, control and background subscriptions must share the production frame queue');
assert.equal((hookSource.match(/onToolExecution: \(execution\) => \{\s*streamBuffer\.flushToolBoundary\(\);/g) ?? []).length, 3,
  'tool facts must not wait for asynchronous animation callbacks');
const streamBufferSource = fs.readFileSync(
  path.join(process.cwd(), 'src/features/chatMessages/transcript/assistantStreamBuffer.ts'), 'utf8',
);
assert.match(
  streamBufferSource,
  /assistantRevealMinimumChunkCharacters = 10;[\s\S]*?assistantRevealMaximumCommits = 72;[\s\S]*?assistantRevealIntervalMs = 32;/,
  'released assistant text must use a deliberate 10-character, bounded accelerated projection',
);
assert.match(
  streamBufferSource,
  /Math\.ceil\(characters\.length \/ assistantRevealMaximumCommits\)/,
  'long replies must raise the chunk size instead of creating an unbounded number of Markdown commits',
);
assert.equal(
  (hookSource.match(
    /streamBuffer\.flushToolBoundary\(animateFinal \? route : undefined\);[\s\S]{0,300}?streamBuffer\.reset\(route,/g,
  ) ?? []).length,
  3,
  'foreground, control, and background streams must preserve process boundaries without exposing the final route before terminal',
);
assert.equal(
  (hookSource.match(
    /onAssistantSegmentCompleted: \(content, chunk\) => \{[\s\S]{0,100}?streamBuffer\.completeSegment\(content, chunk\)/g,
  ) ?? []).length,
  3,
  'foreground, control, and background streams must commit loop text from the canonical segment-completed fact',
);
assert.doesNotMatch(hookSource, /onToolExecution: \(execution\) => \{[\s\S]{0,100}?streamBuffer\.releaseToolBoundary\(\)\.then/,
  'tool lifecycle updates must apply in event order without waiting for reveal animation');
assert.match(
  runtimeChatSource,
  /case 'assistant_segment_completed':[\s\S]{0,240}?onAssistantSegmentCompleted\?\.\(/,
  'the GUI stream adapter must expose the Runtime segment-completed fact',
);

const appSource = readAppViewSources();
assert.match(appSource, /guidanceDeliveryMode === 'immediate'/);
assert.match(
  appSource,
  /const guidanceAnchor: ChatMessage[\s\S]*?turnId: activeTurnId[\s\S]*?onGuideMessage\([\s\S]*?guidanceAnchor,[\s\S]*?text,[\s\S]*?'interrupt_and_continue'/,
);
assert.match(appSource, /guidanceDeliveryMode=\{appSettings\.guidance\.deliveryMode\}/);

const bubbleSource = fs.readFileSync(
  path.join(process.cwd(), 'src', 'features', 'chatMessages', 'MessageBubble.tsx'),
  'utf8',
);
const guidanceActivitySource = fs.readFileSync(path.join(process.cwd(), 'src/features/chatMessages/GuidanceActivity.tsx'), 'utf8');
assert.doesNotMatch(bubbleSource, /guidance-delivery-status|已作为引导发送/);
assert.doesNotMatch(bubbleSource, /发送中/);
assertUiMessage(guidanceActivitySource, 'guidanceActivity.waitingForTheCurrentStep', { zh: '等待当前步骤完成', en: 'Waiting for the current step' });
assertUiMessage(guidanceActivitySource, 'guidanceActivity.guidanceFailedToSend', { zh: '引导发送失败', en: 'Guidance failed to send' });
assert.match(guidanceActivitySource, /guidance-retry-button/);
assert.match(bubbleSource, /isGuidanceBoundaryAssistantMessage\(message\)/);
assert.match(bubbleSource, /guidanceBoundaryRound \? \([\s\S]*?assistantBody/);
assert.match(guidanceActivitySource, /onRetry\(message\)/);
assert.doesNotMatch(bubbleSource, /message-guidance-action|插入引导|Guide this turn|GuidanceDialog/);
assert.doesNotMatch(bubbleSource, /让当前回合停在这里/);
assert.doesNotMatch(
  bubbleSource,
  /finalProcessBody/,
  'Terminal assistant replies must clear loop details from the conversation surface',
);

const summarySource = fs.readFileSync(
  path.join(process.cwd(), 'src', 'features', 'chat', 'ConversationWorkSummary.tsx'),
  'utf8',
);
const workSummaryInspectorSource = fs.readFileSync(
  path.join(process.cwd(), 'src', 'features', 'chat', 'TurnHistoryInspector.tsx'),
  'utf8',
);
const summarySections = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/ConversationWorkSummarySections.tsx'), 'utf8');
const summaryExecution = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/WorkSummaryExecution.tsx'), 'utf8');
const summaryComponents = [summarySource, summarySections, summaryExecution].join('\n');
assert.doesNotMatch(summaryComponents, /data-testid="work-summary-history"/);
assert.match(bubbleSource, /completedHistory\.length > 0 \|\| taskPlan[\s\S]*?<AssistantCompletedDisclosure/);
// Task details share the inspector. Only turn references may open turn history.
assert.doesNotMatch(summaryComponents, /turn-history|TurnHistoryInspector/);
assert.match(summarySource, /\(onOpenTask \?\? host\?\.openWorkSummary \?\? openWorkSummaryInspector\)\(detail\)/);
assert.match(summarySource, /onOpenTask=\{openTask\}/);
for (const component of [summarySections, summaryExecution]) {
  assert.deepEqual([...component.matchAll(/kind:\s*['"]([^'"]+)['"]/g)].map(match => match[1]).sort(), ['subagent-task', 'team-run']);
}
assert.match(summarySource, /onOpenOutput=\{openOutput\}/);
assert.match(summarySource, /onOpenChangeReview=\{onOpenChangeReview && \(\(\) => \{ onNavigate\?\.\(\); onOpenChangeReview\(\); \}\)\}/);
const referenceSource = fs.readFileSync(path.join(process.cwd(), 'src/features/composer/PromptReferenceLink.tsx'), 'utf8');
const inspectorSource = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/WorkSummaryInspector.tsx'), 'utf8');
assert.match(referenceSource, /openWorkSummaryInspector\(\{ kind: 'turn-history', sessionId: reference.sessionId, turnId: reference.turnId/);
assert.match(referenceSource, /host\.openWorkSummary\?\.\(\{ kind: 'turn-history', sessionId: reference.sessionId, turnId: reference.turnId/);
assert.match(inspectorSource, /detail.kind === 'turn-history'\s*\? <TurnHistoryInspector/);
assert.match(workSummaryInspectorSource, /<AssistantLoopHistoryBlock/);

const transcript = await loadChatTranscript();
const {
  appendAssistantDelta,
  appendAssistantTextAfterToolBoundary,
  appendToolExecution,
  applyAssistantRevision,
  applyAssistantSegmentBoundary,
  createAssistantStreamDeltaBuffer,
  mergeFinalStreamMessages,
  markOptimisticChatRequestAccepted,
  markOptimisticChatRequestFailed,
  normalizeActiveTurnTranscriptForDisplay,
  normalizeChatMessagesForDisplay,
  optimisticGuidanceMessage,
  reconcileOptimisticGuidance,
} = transcript;

const persistedGuidanceProjection = projectRuntimeTurnMessages({
  turnId: 'persisted-guidance-turn',
  turnSequence: 1,
  createdAt: '2026-09-01T14:40:51.000Z',
  completedAt: '2026-09-01T14:42:15.000Z',
  status: 'completed',
  reason: 'model_response_completed',
  usage: {},
  messages: [
    {
      messageId: 'persisted-user',
      turnId: 'persisted-guidance-turn',
      turnSequence: 1,
      messageIndex: 0,
      createdAt: '2026-09-01T14:40:51.000Z',
      message: { role: 'user', content: '原始问题' },
    },
    {
      messageId: 'persisted-assistant-before-guidance',
      turnId: 'persisted-guidance-turn',
      turnSequence: 1,
      messageIndex: 1,
      createdAt: '2026-09-01T14:42:12.683Z',
      message: { role: 'assistant', content: '引导前已完成的回答' },
    },
    {
      messageId: 'persisted-guidance',
      turnId: 'persisted-guidance-turn',
      turnSequence: 1,
      messageIndex: 2,
      createdAt: '2026-09-01T14:42:11.254Z',
      message: { role: 'user', name: 'turn_guidance', content: '不用了' },
    },
    {
      messageId: 'persisted-assistant-after-guidance',
      turnId: 'persisted-guidance-turn',
      turnSequence: 1,
      messageIndex: 3,
      createdAt: '2026-09-01T14:42:15.000Z',
      message: { role: 'assistant', content: '好的，那就到这' },
    },
  ],
}, 'persisted-guidance-session');

assert.equal(
  persistedGuidanceProjection[1].metadata.segment_boundary,
  'turn_guidance',
  'a committed assistant reply immediately before guidance must remain user-visible',
);
assert.equal(persistedGuidanceProjection[2].metadata.turn_guidance, true);
assert.equal(persistedGuidanceProjection[2].metadata.guidance_delivery, 'sent');
assert.equal(
  persistedGuidanceProjection[3].metadata.cardbush_turn_duration_ms,
  84_000,
  'the final reply must retain whole-turn timing from the original user bubble to done',
);
assert.equal(
  persistedGuidanceProjection[3].metadata.cardbush_segment_duration_ms,
  3746,
  'the post-guidance reply must preserve its own segment timing separately',
);
assert.deepEqual(
  plain(normalizeChatMessagesForDisplay(persistedGuidanceProjection).map(
    (message) => [message.role, message.content],
  )),
  [
    ['user', '原始问题'],
    ['assistant', '引导前已完成的回答'],
    ['user', '不用了'],
    ['assistant', '好的，那就到这'],
  ],
  'terminal rehydration must preserve both assistant replies around guidance',
);

const optimisticChatState = {
  'chat-session': [
    {
      id: 'chat-user-local',
      role: 'user',
      content: '还在吗',
      status: 'pending',
      metadata: { message_delivery: 'pending' },
    },
    {
      id: 'chat-assistant-local',
      role: 'assistant',
      content: '',
      metadata: { optimistic_request_id: 'chat-user-local' },
    },
  ],
};
const acceptedChatState = markOptimisticChatRequestAccepted(
  optimisticChatState,
  'chat-session',
  'chat-user-local',
);
assert.equal(acceptedChatState['chat-session'][0].status, 'sent');
assert.equal(
  acceptedChatState['chat-session'][0].metadata.message_delivery,
  'accepted',
);
const failedChatState = markOptimisticChatRequestFailed(
  optimisticChatState,
  'chat-session',
  'chat-user-local',
  'chat-assistant-local',
);
assert.equal(failedChatState['chat-session'].length, 1);
assert.equal(failedChatState['chat-session'][0].status, 'failed');
assert.equal(
  failedChatState['chat-session'][0].metadata.message_delivery,
  'failed',
);

assert.deepEqual(
  plain(normalizeChatMessagesForDisplay([
    {
      id: 'runtime-goal-check',
      role: 'user',
      content: 'call update_goal',
      metadata: { runtime_user_label: 'goal_self_check' },
    },
    { id: 'assistant-final', role: 'assistant', content: 'done' },
  ])),
  [{ id: 'assistant-final', role: 'assistant', content: 'done' }],
  'runtime goal self-check prompts must not be rendered as real user messages',
);

const streamedAtBoundary = [];
const boundaryBuffer = createAssistantStreamDeltaBuffer((delta) => {
  streamedAtBoundary.push(delta);
});
boundaryBuffer.push('先说明我要读取配置。');
boundaryBuffer.flushToolBoundary();
assert.equal(streamedAtBoundary.join(''), '先说明我要读取配置。');
boundaryBuffer.push('工具完成后继续解释。');
assert.equal(streamedAtBoundary.join(''), '先说明我要读取配置。');
boundaryBuffer.flushToolBoundary();
assert.equal(
  streamedAtBoundary.join(''),
  '先说明我要读取配置。工具完成后继续解释。',
);
boundaryBuffer.dispose();

const completedSegmentChunks = [];
const completedSegmentBuffer = createAssistantStreamDeltaBuffer((delta, release) => {
  completedSegmentChunks.push({ delta, release });
}, { revealIntervalMs: 1 });
completedSegmentBuffer.push('协议完成事件前');
completedSegmentBuffer.push('保持在 React 之外。');
assert.equal(completedSegmentChunks.length, 0);
await completedSegmentBuffer.completeSegmentSnapshot(
  '协议完成事件前保持在 React 之外。',
  {
    reason: 'segment_completed',
    eventId: 'event-segment-completed-1',
    segmentId: 'assistant-segment-1',
    segmentOrdinal: 1,
  },
);
assert.equal(
  completedSegmentChunks.map((chunk) => chunk.delta).join(''),
  '协议完成事件前保持在 React 之外。',
);
assert.ok(
  completedSegmentChunks.length > 1 && completedSegmentChunks.length <= 72,
  'a released segment should visibly advance in a bounded number of chunks',
);
assert.deepEqual(
  plain(completedSegmentChunks.at(-1)?.release),
  {
    reason: 'segment_completed',
    eventId: 'event-segment-completed-1',
    segmentId: 'assistant-segment-1',
    segmentOrdinal: 1,
  },
  'only the settled chunk should carry the canonical completion metadata',
);
const firstSegmentCommitCount = completedSegmentChunks.length;
await completedSegmentBuffer.completeSegmentSnapshot(
  '协议完成事件前保持在 React 之外。',
  {
    reason: 'segment_completed',
    eventId: 'event-segment-completed-1',
    segmentId: 'assistant-segment-1',
    segmentOrdinal: 1,
  },
);
assert.equal(
  completedSegmentChunks.length,
  firstSegmentCommitCount,
  'duplicate completed facts must not create duplicate React commits',
);
completedSegmentBuffer.push('第二段先以 delta 到达。');
await completedSegmentBuffer.completeSegmentSnapshot(
  '第二段先以 delta 到达。',
  {
    reason: 'segment_completed',
    eventId: 'event-segment-completed-2',
    segmentId: 'assistant-segment-2',
    segmentOrdinal: 2,
  },
);
await completedSegmentBuffer.completeFinalSnapshot(
  '协议完成事件前保持在 React 之外。第二段先以 delta 到达。',
);
await completedSegmentBuffer.releaseTerminal();
assert.equal(
  completedSegmentChunks.map((chunk) => chunk.delta).join(''),
  '协议完成事件前保持在 React 之外。第二段先以 delta 到达。',
  'an aggregate final snapshot must not duplicate individually completed protocol segments',
);
completedSegmentBuffer.dispose();

const toolPreludeSessionId = 'tool-prelude-session';
const toolPreludeAssistantId = 'tool-prelude-assistant';
const toolPreludeText = '好，把这个升级为一条命令出整套月报。先侦察现有脚本的输入输出结构：';
let toolPreludeState = {
  [toolPreludeSessionId]: [{
    id: toolPreludeAssistantId,
    role: 'assistant',
    content: '',
    createdAt: '2026-09-03T03:08:08.000Z',
  }],
};
const toolPreludeBuffer = createAssistantStreamDeltaBuffer((delta, release) => {
  toolPreludeState = appendAssistantDelta(
    toolPreludeState,
    toolPreludeSessionId,
    toolPreludeAssistantId,
    delta,
    undefined,
    release,
  );
}, { revealIntervalMs: 1 });
toolPreludeBuffer.push(toolPreludeText);
void toolPreludeBuffer.completeSegmentSnapshot(toolPreludeText, {
  reason: 'segment_completed',
  eventId: 'tool-prelude-completed',
  segmentId: 'tool-prelude-segment',
  segmentOrdinal: 1,
});
await toolPreludeBuffer.releaseToolBoundary();
toolPreludeState = appendToolExecution(
  toolPreludeState,
  toolPreludeSessionId,
  toolPreludeAssistantId,
  {
    id: 'tool-after-prelude',
    name: 'terminal',
    state: 'running',
    summary: '执行命令',
    output: '',
    success: true,
    durationMs: 0,
    createdAt: '2026-09-03T03:08:09.000Z',
    contentOffset: 0,
    metadata: {},
  },
);
assert.equal(toolPreludeState[toolPreludeSessionId][0].content, toolPreludeText);
assert.equal(
  toolPreludeState[toolPreludeSessionId][0].toolExecutions[0].contentOffset,
  toolPreludeText.length,
  'a tool must attach after the complete prelude, never after its first accelerated chunk',
);
toolPreludeBuffer.dispose();

const eagerStreamChunks = [];
const eagerStreamBuffer = createAssistantStreamDeltaBuffer((delta) => {
  eagerStreamChunks.push(delta);
}, { revealIntervalMs: 1 });
eagerStreamBuffer.push('这是一个足够长的首段内容，用来验证持续到达的 token 会尽早显示。');
assert.equal(
  eagerStreamChunks.length,
  0,
  'incoming final text must remain outside React while the turn is active',
);
await new Promise((resolve) => setTimeout(resolve, 170));
assert.equal(
  eagerStreamChunks.length,
  0,
  'time alone must not make the frontend guess that buffered text is the final answer',
);
await eagerStreamBuffer.releaseTerminal();
assert.equal(
  eagerStreamChunks.join(''),
  '这是一个足够长的首段内容，用来验证持续到达的 token 会尽早显示。',
);
assert.ok(eagerStreamChunks.length > 1 && eagerStreamChunks.length <= 72);
eagerStreamBuffer.dispose();

const backgroundRevealChunks = [];
const backgroundRevealBuffer = createAssistantStreamDeltaBuffer((delta) => {
  backgroundRevealChunks.push(delta);
}, {
  revealIntervalMs: 1,
  shouldAnimate: () => false,
});
backgroundRevealBuffer.push('后台会话不应该消耗前台的 Markdown 动画预算。'.repeat(64));
await backgroundRevealBuffer.releaseTerminal();
assert.equal(
  backgroundRevealChunks.length,
  1,
  'a background or reduced-motion release must settle in one commit',
);
backgroundRevealBuffer.dispose();

const interruptedRevealChunks = [];
const interruptedRevealBuffer = createAssistantStreamDeltaBuffer((delta) => {
  interruptedRevealChunks.push(delta);
}, { revealIntervalMs: 20 });
const interruptedRevealText = '正在加速呈现但随后进入停止或失败收尾。'.repeat(24);
interruptedRevealBuffer.push(interruptedRevealText);
const interruptedRevealDrain = interruptedRevealBuffer.completeSegmentSnapshot(
  interruptedRevealText,
  {
    reason: 'segment_completed',
    eventId: 'event-interrupted-reveal',
    segmentId: 'assistant-interrupted-reveal',
    segmentOrdinal: 3,
  },
);
await interruptedRevealBuffer.flushAllStreaming();
await interruptedRevealDrain;
assert.equal(interruptedRevealChunks.join(''), interruptedRevealText);
assert.ok(
  interruptedRevealChunks.length <= 2,
  'an explicit non-terminal flush must cancel the visual delay and preserve all text',
);
interruptedRevealBuffer.dispose();

const finalSnapshotChunks = [];
const finalSnapshotBuffer = createAssistantStreamDeltaBuffer((delta) => {
  finalSnapshotChunks.push(delta);
}, { revealIntervalMs: 1 });
const finalSnapshotText = '这是仅在 done 事件中返回的完整终轮内容，用于验证前端只提交一次稳定快照。'.repeat(256);
const finalSnapshotDrain = finalSnapshotBuffer.completeFinalSnapshot(finalSnapshotText);
assert.equal(
  finalSnapshotChunks.join(''),
  '',
  'an authoritative final snapshot must remain frozen until the terminal event arrives',
);
const finalSnapshotReveal = finalSnapshotBuffer.releaseTerminal();
await Promise.all([finalSnapshotDrain, finalSnapshotReveal]);
assert.equal(finalSnapshotChunks.join(''), finalSnapshotText);
assert.ok(
  finalSnapshotChunks.length > 1 && finalSnapshotChunks.length <= 72,
  'a final-only snapshot should animate, but never exceed the render budget',
);
finalSnapshotBuffer.dispose();

const reorderedTerminalChunks = [];
const reorderedTerminalBuffer = createAssistantStreamDeltaBuffer((delta) => {
  reorderedTerminalChunks.push(delta);
}, { revealIntervalMs: 1 });
await reorderedTerminalBuffer.releaseTerminal();
const reorderedTerminalText = Array.from(
  { length: 2_000 },
  (_, index) => `延迟片段-${index};`,
).join('');
for (let index = 0; index < reorderedTerminalText.length; index += 7) {
  reorderedTerminalBuffer.push(reorderedTerminalText.slice(index, index + 7));
}
assert.equal(
  reorderedTerminalChunks.length,
  0,
  'late token events after an early terminal must remain coalesced outside React',
);
await reorderedTerminalBuffer.completeFinalSnapshot(reorderedTerminalText);
assert.equal(reorderedTerminalChunks.join(''), reorderedTerminalText);
assert.ok(
  reorderedTerminalChunks.length > 1 && reorderedTerminalChunks.length <= 72,
  'terminal-before-final reordering must still use the bounded accelerated projection',
);
const reorderedTerminalCommitCount = reorderedTerminalChunks.length;
await reorderedTerminalBuffer.completeFinalSnapshot(reorderedTerminalText);
await reorderedTerminalBuffer.releaseTerminal();
assert.equal(
  reorderedTerminalChunks.length,
  reorderedTerminalCommitCount,
  'duplicate final snapshots and terminal events must be idempotent',
);
reorderedTerminalBuffer.dispose();

const interruptedChunks = [];
const interruptedBuffer = createAssistantStreamDeltaBuffer((delta) => {
  interruptedChunks.push(delta);
});
interruptedBuffer.push('停止前已经收到但尚未显示的内容。');
await interruptedBuffer.flushAllStreaming();
assert.equal(
  interruptedChunks.join(''),
  '停止前已经收到但尚未显示的内容。',
  'Stop and failure terminals must preserve buffered output without waiting for reveal animation',
);
interruptedBuffer.dispose();

const sessionId = 'session-1';
const initialAssistantId = 'assistant-local';
const guidance = optimisticGuidanceMessage({
  clientMessageId: 'client-guidance-1',
  conversationId: sessionId,
  turnId: 'turn-1',
  content: '请补充风险说明',
  mode: 'append_context',
});
let state = {
  [sessionId]: [
    { id: 'user-1', role: 'user', content: '原始问题', turnId: 'turn-1' },
    {
      id: initialAssistantId,
      messageId: 'assistant-segment-1',
      assistantMessageId: 'assistant-segment-1',
      role: 'assistant',
      content: '第一轮',
      turnId: 'turn-1',
      metadata: { assistant_segment_index: 1 },
    },
    guidance,
  ],
};
state = appendAssistantDelta(state, sessionId, initialAssistantId, '第二轮', {
  messageId: 'assistant-segment-2',
  assistantSegmentIndex: 2,
  turnId: 'turn-1',
});
state = appendAssistantDelta(state, sessionId, initialAssistantId, '继续', {
  messageId: 'assistant-segment-2',
  assistantSegmentIndex: 2,
  turnId: 'turn-1',
});
assert.deepEqual(
  plain(state[sessionId].map((message) => [message.role, message.content])),
  [
    ['user', '原始问题'],
    ['assistant', '第一轮'],
    ['user', '请补充风险说明'],
    ['assistant', '第二轮继续'],
  ],
);
state = reconcileOptimisticGuidance(
  state,
  sessionId,
  'client-guidance-1',
  'client-guidance-1',
);
assert.equal(state[sessionId][2].status, 'queued');
assert.equal(state[sessionId][2].metadata.guidance_delivery, 'queued');

state = applyAssistantSegmentBoundary(
  state,
  sessionId,
  initialAssistantId,
  {
    kind: 'loop_transition',
    reason: 'turn_guidance_applied',
    turnId: 'turn-1',
    messageId: '',
    guidanceMessageId: 'client-guidance-1',
    previousAssistantMessageId: 'assistant-segment-1',
  },
);
assert.equal(state[sessionId][2].status, 'sent');
assert.equal(state[sessionId][2].metadata.guidance_delivery, 'sent');

state = applyAssistantSegmentBoundary(
  state,
  sessionId,
  initialAssistantId,
  {
    kind: 'loop_transition',
    reason: 'turn_guidance_pending',
    turnId: 'turn-1',
    messageId: 'assistant-segment-2',
    assistantSegmentIndex: 2,
    previousAssistantSegmentIndex: 1,
    nextAssistantSegmentIndex: 2,
  },
);
assert.equal(state[sessionId][1].status, 'completed');
assert.equal(state[sessionId][1].metadata.segment_complete, true);
assert.equal(state[sessionId][3].messageId, 'assistant-segment-2');

state = appendToolExecution(state, sessionId, initialAssistantId, {
  id: 'tool-segment-2',
  name: 'read_file',
  state: 'completed',
  summary: 'read',
  output: 'ok',
  success: true,
  durationMs: 12,
  createdAt: '2026-08-12T08:00:01Z',
  contentOffset: 0,
  turnId: 'turn-1',
  assistantMessageId: 'assistant-segment-2',
  assistantSegmentIndex: 2,
  metadata: {},
});
assert.equal(state[sessionId][1].toolExecutions, undefined);
assert.equal(state[sessionId][3].toolExecutions[0].id, 'tool-segment-2');
assert.equal(
  state[sessionId][3].toolExecutions[0].contentOffset,
  state[sessionId][3].content.length,
);
assert.equal(state[sessionId][3].toolExecutions[0].contentOffsetExplicit, true);

state = appendAssistantDelta(
  state,
  sessionId,
  initialAssistantId,
  '工具完成后继续说明。',
  {
    messageId: 'assistant-segment-2',
    assistantSegmentIndex: 2,
    turnId: 'turn-1',
  },
);
assert.equal(
  state[sessionId][3].toolExecutions[0].contentOffset,
  '第二轮继续'.length,
);
assert.equal(
  state[sessionId][3].content,
  '第二轮继续\n\n工具完成后继续说明。',
);

assert.equal(
  appendAssistantTextAfterToolBoundary(
    {
      id: 'assistant-progress',
      role: 'assistant',
      content: '我先读取入口文件。',
      toolExecutions: [{ contentOffset: 9 }],
    },
    '现在继续读取样式文件。',
  ),
  '我先读取入口文件。\n\n现在继续读取样式文件。',
);

state = mergeFinalStreamMessages(
  state,
  sessionId,
  [
    {
      id: 'msg-user-1',
      messageId: 'msg-user-1',
      role: 'user',
      content: '原始问题',
      turnId: 'turn-1',
      messageIndex: 0,
    },
    {
      id: 'assistant-segment-1',
      messageId: 'assistant-segment-1',
      role: 'assistant',
      content: '第一轮',
      turnId: 'turn-1',
      messageIndex: 1,
      metadata: {
        assistant_segment_index: 1,
        transcript_kind: 'assistant_segment',
        segment_complete: true,
        segment_boundary: 'turn_guidance',
        sealed_by_client_message_id: 'client-guidance-1',
        next_assistant_segment_index: 2,
      },
    },
    {
      id: 'msg-guidance-1',
      messageId: 'msg-guidance-1',
      clientMessageId: 'client-guidance-1',
      role: 'user',
      content: '请补充风险说明',
      turnId: 'turn-1',
      messageIndex: 2,
      metadata: { turn_guidance: true, client_message_id: 'client-guidance-1' },
    },
    {
      id: 'assistant-segment-2',
      messageId: 'assistant-segment-2',
      role: 'assistant',
      content: '第二轮继续',
      turnId: 'turn-1',
      messageIndex: 3,
      metadata: { assistant_segment_index: 2, transcript_kind: 'assistant_final' },
    },
  ],
  {
    turnId: 'turn-1',
    temporaryMessageIds: [initialAssistantId],
    toolSourceMessageId: initialAssistantId,
  },
);
assert.deepEqual(
  plain(state[sessionId].map((message) => [message.role, message.content])),
  [
    ['user', '原始问题'],
    ['assistant', '第一轮'],
    ['user', '请补充风险说明'],
    ['assistant', '第二轮继续'],
  ],
);
assert.equal(state[sessionId][3].toolExecutions[0].id, 'tool-segment-2');

const loopSessionId = 'loop-history-session';
const loopTurnId = 'loop-history-turn';
const archivedLoopMessages = [1, 2, 3].map((index) => ({
  id: `persisted-loop-${index}`,
  messageId: `persisted-loop-${index}`,
  role: 'assistant',
  content: `历史 loop ${index}`,
  turnId: loopTurnId,
  status: 'superseded',
  loopIndex: index,
  sequence: index,
  metadata: {
    transcript_kind: 'assistant_loop',
    assistant_segment_index: index,
  },
}));
const temporaryLoopMessage = {
  id: 'temporary-loop-4',
  role: 'assistant',
  content: '当前 loop 4',
  turnId: loopTurnId,
  status: 'superseded',
  loopIndex: 4,
  sequence: 4,
  metadata: {
    transcript_kind: 'assistant_loop',
    assistant_segment_index: 4,
  },
  loopHistory: archivedLoopMessages,
};
const loopState = mergeFinalStreamMessages(
  { [loopSessionId]: [temporaryLoopMessage] },
  loopSessionId,
  [{
    id: 'persisted-final-loop-answer',
    messageId: 'persisted-final-loop-answer',
    role: 'assistant',
    content: '最终答案',
    turnId: loopTurnId,
    status: 'complete',
    metadata: {
      transcript_kind: 'assistant_final',
      assistant_segment_index: 5,
    },
  }],
  {
    turnId: loopTurnId,
    temporaryMessageIds: [temporaryLoopMessage.id],
  },
);

assert.match(
  hookSource,
  /onFinalAssistantText: \(text, chunk\) => \{[\s\S]{0,180}streamBuffer\.completeRoute\(text, chunk\)/,
  'final assistant snapshots must pass through the factual stream buffer',
);
assert.equal(
  (hookSource.match(
    /!terminalSnapshot\.stopped && terminalSnapshot\.status === 'completed'[\s\S]{0,100}?streamBuffer\.releaseTerminal\(\)[\s\S]{0,100}?streamBuffer\.flushAllStreaming\(\)/g,
  ) ?? []).length,
  2,
  'foreground and control streams must release completed terminals and flush interrupted terminals immediately',
);
assert.doesNotMatch(
  hookSource,
  /onToolExecution: \(execution\) => \{\s*void streamBuffer\.flushAllStreaming\(\)\.then/,
);
assert.deepEqual(
  plain(loopState[loopSessionId][0].loopHistory.map((message) => message.content)),
  ['历史 loop 1', '历史 loop 2', '历史 loop 3', '当前 loop 4'],
);

const reloadedLoopState = normalizeChatMessagesForDisplay([
  {
    id: 'persisted-user-reload',
    role: 'user',
    content: '历史重载',
    turnId: loopTurnId,
    messageIndex: 0,
  },
  ...[1, 2].map((index) => ({
    id: `persisted-segment-${index}`,
    messageId: `persisted-segment-${index}`,
    role: 'assistant',
    content: `历史 message ${index}`,
    turnId: loopTurnId,
    status: 'complete',
    messageIndex: index,
    metadata: {
      transcript_kind: 'assistant_segment',
      history_visibility: 'ephemeral',
      assistant_segment_index: index,
    },
  })),
  {
    id: 'persisted-final-reload',
    messageId: 'persisted-final-reload',
    role: 'assistant',
    content: '历史最终回答',
    turnId: loopTurnId,
    status: 'complete',
    messageIndex: 3,
    metadata: {
      transcript_kind: 'assistant_final',
      assistant_segment_index: 3,
    },
  },
]);
assert.deepEqual(
  plain(reloadedLoopState.map((message) => [message.role, message.content])),
  [['user', '历史重载'], ['assistant', '历史最终回答']],
);
assert.deepEqual(
  plain(reloadedLoopState[1].loopHistory.map((message) => message.content)),
  ['历史 message 1', '历史 message 2'],
);

const displayed = normalizeChatMessagesForDisplay(state[sessionId]);
assert.deepEqual(
  plain(displayed.map((message) => [message.role, message.content])),
  [
    ['user', '原始问题'],
    ['assistant', '第一轮'],
    ['user', '请补充风险说明'],
    ['assistant', '第二轮继续'],
  ],
);
assert.equal(displayed[1].metadata.segment_boundary, 'turn_guidance');
assert.equal(displayed[3].loopHistory, undefined);

const rerunProjection = normalizeChatMessagesForDisplay([
  {
    id: 'rerun-user',
    role: 'user',
    content: '更新后的问题',
    turnId: 'original-turn',
    messageIndex: 0,
  },
  {
    id: 'rerun-old-assistant',
    role: 'assistant',
    content: '旧的中断回复',
    turnId: 'original-turn',
    status: 'complete',
    messageIndex: 1,
    metadata: { __bush_superseded: true },
  },
  {
    id: 'rerun-new-assistant',
    role: 'assistant',
    content: '重跑后的最终回复',
    turnId: 'replacement-turn',
    status: 'complete',
    messageIndex: 2,
    metadata: { transcript_kind: 'assistant_final' },
  },
]);
assert.deepEqual(
  plain(rerunProjection.map((message) => [message.role, message.content])),
  [
    ['user', '更新后的问题'],
    ['assistant', '重跑后的最终回复'],
  ],
  'a persisted superseded rerun branch must not return to the visible transcript',
);

let revisionState = {
  'revision-session': [{
    id: 'revision-assistant',
    role: 'assistant',
    content: '先读取入口文件。',
    turnId: 'revision-turn',
    status: 'streaming',
    toolExecutions: [{
      id: 'revision-tool-1',
      name: 'read_file',
      state: 'completed',
      summary: '入口文件读取完成',
      output: 'ok',
      success: true,
      durationMs: 4,
      createdAt: '2026-08-14T00:00:01Z',
      contentOffset: '先读取入口文件。'.length,
      metadata: {},
    }],
  }],
};
revisionState = applyAssistantRevision(
  revisionState,
  'revision-session',
  'revision-assistant',
  {
    action: 'replace',
    reason: 'tool_preamble',
    turnId: 'revision-turn',
    content: '继续检查样式文件。',
  },
);
revisionState = appendToolExecution(
  revisionState,
  'revision-session',
  'revision-assistant',
  {
    id: 'revision-tool-2',
    name: 'read_file',
    state: 'completed',
    summary: '样式文件读取完成',
    output: 'ok',
    success: true,
    durationMs: 5,
    createdAt: '2026-08-14T00:00:02Z',
    contentOffset: 0,
    metadata: {},
  },
);
revisionState = applyAssistantRevision(
  revisionState,
  'revision-session',
  'revision-assistant',
  {
    action: 'replace',
    reason: 'tool_preamble',
    turnId: 'revision-turn',
    content: '最后执行验证。',
  },
);
assert.deepEqual(
  plain(revisionState['revision-session'][0].loopHistory.map((message) => message.content)),
  ['先读取入口文件。', '继续检查样式文件。'],
  'every pre-tool assistant segment must remain visible until the terminal turn',
);
assert.equal(revisionState['revision-session'][0].loopHistory[0].toolExecutions[0].id, 'revision-tool-1');
assert.equal(revisionState['revision-session'][0].loopHistory[1].toolExecutions[0].id, 'revision-tool-2');
assert.equal(revisionState['revision-session'][0].metadata.transcript_kind, 'assistant_segment');

const beforeEmptyPreamble = revisionState;
revisionState = applyAssistantRevision(
  revisionState,
  'revision-session',
  'revision-assistant',
  {
    action: 'replace',
    reason: 'tool_preamble',
    turnId: 'revision-turn',
    content: '',
  },
);
assert.equal(
  revisionState,
  beforeEmptyPreamble,
  'an empty bookkeeping preamble must not erase visible assistant text',
);

const activeProjection = normalizeActiveTurnTranscriptForDisplay([
  {
    id: 'active-segment-1',
    role: 'assistant',
    content: '第一段惯性回复',
    turnId: 'active-turn',
    taskPlan: {
      protocol: 'bush.task_plan.v1',
      planId: 'active-plan',
      sessionId: 'active-session',
      nodes: [{ step: '执行第一步', status: 'in_progress' }],
      explanation: '',
      active: true,
    },
  },
  {
    id: 'active-segment-2',
    role: 'assistant',
    content: '第二段惯性回复',
    turnId: 'active-turn',
  },
], 'active-turn');
assert.equal(activeProjection.length, 1);
assert.equal(
  activeProjection[0].renderKey,
  'active-segment-1',
  'the first visible assistant segment must keep ownership of the active React row key',
);
assert.equal(activeProjection[0].id, 'active-segment-2', 'the current Runtime segment keeps its real identity');
assert.equal(activeProjection[0].content, '第二段惯性回复');
assert.deepEqual(
  plain(activeProjection[0].loopHistory.map((message) => message.content)),
  ['第一段惯性回复'],
);
assert.equal(activeProjection[0].taskPlan.planId, 'active-plan');

const activeGuidanceProjection = normalizeActiveTurnTranscriptForDisplay([
  {
    id: 'active-guidance-segment-1',
    role: 'assistant',
    content: '引导前的回复',
    turnId: 'active-guidance-turn',
    metadata: {
      assistant_segment_index: 1,
      segment_complete: true,
      segment_boundary: 'turn_guidance',
      next_assistant_segment_index: 2,
    },
    loopHistory: [{ id: 'loop-1', role: 'assistant', content: '已完成的过程' }],
  },
  {
    id: 'active-guidance-user',
    role: 'user',
    content: '改为回答工具列表',
    turnId: 'active-guidance-turn',
    metadata: { turn_guidance: true },
  },
  {
    id: 'active-guidance-segment-2',
    role: 'assistant',
    content: '引导后的回复',
    turnId: 'active-guidance-turn',
    metadata: { assistant_segment_index: 2 },
  },
], 'active-guidance-turn');
assert.deepEqual(
  plain(activeGuidanceProjection.map((message) => [message.role, message.content])),
  [
    ['assistant', '引导前的回复'],
    ['user', '改为回答工具列表'],
    ['assistant', '引导后的回复'],
  ],
  'a guidance boundary must remain a visible assistant/user/assistant sequence while streaming',
);

// Guidance can follow several model rounds, with tool results between the
// assistant owning the last call and the applied user message.
const multiRoundTurn = {
  turnId: 'multi-guidance-turn', status: 'completed',
  createdAt: '2026-09-15T10:00:00Z', completedAt: '2026-09-15T10:00:12Z',
  messages: [
    ['user', 'Original request'],
    ['assistant', 'Before guidance: diagnosis'],
    ['tool', 'Diagnostic result'],
    ['assistant', 'Before guidance: explanation'],
    ['assistant', ''],
    ['tool', 'Last tool result before guidance'],
    ['user', 'First guidance', 'turn_guidance'],
    ['assistant', 'After first guidance'],
    ['assistant', ''],
    ['tool', 'Another result'],
    ['user', 'Second guidance', 'turn_guidance'],
    ['assistant', 'After second guidance'],
    ['assistant', 'Final answer'],
  ].map(([role, content, name], index) => ({
    messageId: `multi-${index}`, turnId: 'multi-guidance-turn',
    turnSequence: 1, messageIndex: index,
    createdAt: new Date(Date.parse('2026-09-15T10:00:00Z') + index * 1000).toISOString(),
    message: { role, content, ...(name ? { name } : {}) },
  })),
};
const multiRoundProjected = projectRuntimeTurnMessages(multiRoundTurn, 'multi-guidance-session');
assert.equal(multiRoundProjected[4].metadata.segment_boundary, 'turn_guidance',
  'tool results must not hide the preceding assistant guidance boundary');
assert.equal(multiRoundProjected[8].metadata.segment_boundary, 'turn_guidance');
const multiRoundVisible = multiRoundProjected.filter(message => message.role !== 'tool').map(message => ({
  ...message,
  ...(message.id === 'multi-4' || message.id === 'multi-8' ? { toolExecutions: [{
    id: `tool-${message.id}`, name: 'terminal', state: 'completed', success: true,
    summary: 'Run check', output: '', durationMs: 1, metadata: {}, contentOffset: 0,
    createdAt: message.createdAt, assistantMessageId: message.id,
  }] } : {}),
}));
function assertGuidanceGroups(messages, stage) {
  const assistants = messages.filter(message => message.role === 'assistant');
  assert.deepEqual(plain(assistants.map(message => [
    ...(message.loopHistory ?? []).map(item => item.content).filter(Boolean),
    message.content,
  ].filter(Boolean))), [
    ['Before guidance: diagnosis', 'Before guidance: explanation'],
    ['After first guidance'],
    ['After second guidance', 'Final answer'],
  ], `${stage}: earlier narration must stay above its guidance boundary`);
  assert.deepEqual(plain(messages.map(message => message.id)),
    ['multi-0', 'multi-4', 'multi-6', 'multi-8', 'multi-10', 'multi-12'],
    `${stage}: preserve assistant/user group order`);
  assert.equal(assistants.flatMap(message => [...(message.loopHistory ?? []), message])
    .flatMap(message => message.toolExecutions ?? []).length, 2, `${stage}: keep each tool once`);
}
assertGuidanceGroups(normalizeChatMessagesForDisplay(multiRoundVisible), 'history');
const multiRoundLive = multiRoundVisible.map(message => message.role !== 'assistant' ? message : ({
  ...message, status: message.metadata.segment_boundary ? 'completed' : 'streaming',
  metadata: { ...message.metadata, transcript_kind: undefined },
}));
assertGuidanceGroups(normalizeActiveTurnTranscriptForDisplay(
  normalizeChatMessagesForDisplay(multiRoundLive), 'multi-guidance-turn'), 'live');
const multiRoundLegacyLoops = multiRoundVisible.map(message =>
  ['multi-1', 'multi-3', 'multi-7', 'multi-11'].includes(message.id)
    ? { ...message, status: 'superseded', metadata: { ...message.metadata, transcript_kind: 'assistant_loop' } }
    : message);
assertGuidanceGroups(normalizeChatMessagesForDisplay(multiRoundLegacyLoops), 'archived loops');
const multiRoundLocal = multiRoundLive.map(message => message.id === 'multi-1'
  ? { ...message, id: 'local-placeholder', messageId: message.id, assistantMessageId: message.id }
  : message);
assertGuidanceGroups(normalizeChatMessagesForDisplay(mergeFinalStreamMessages(
  { 'multi-guidance-session': multiRoundLocal }, 'multi-guidance-session', multiRoundVisible,
  { turnId: 'multi-guidance-turn', temporaryMessageIds: ['local-placeholder'], toolSourceMessageId: 'local-placeholder' },
)['multi-guidance-session']), 'terminal replacement');

// A queued user row can arrive between model rounds, before the runtime seals
// the actual guidance boundary. Check the rendered projection at every stage,
// not just the raw array or the eventual persisted history.
const queuedTurn = 'queued-guidance-turn';
const queuedSession = 'queued-guidance-session';
const queuedRoute = { turnId: queuedTurn, messageId: 'queued-assistant-2', sequence: 20,
  createdAt: '2026-09-18T10:00:03Z' };
const queuedInput = { ...optimisticGuidanceMessage({
  clientMessageId: 'queued-guidance', conversationId: queuedSession, turnId: queuedTurn,
  content: '视频用 fast', mode: 'append_context',
}), createdAt: '2026-09-18T10:00:02Z' };
let queuedState = { [queuedSession]: [
  { id: 'queued-user', role: 'user', content: '制作视频', turnId: queuedTurn,
    sequence: 1, createdAt: '2026-09-18T10:00:00Z' },
  { id: 'queued-assistant-1', messageId: 'queued-assistant-1', role: 'assistant',
    content: '先确认环境', turnId: queuedTurn, status: 'streaming', sequence: 2,
    createdAt: '2026-09-18T10:00:01Z' },
  queuedInput,
] };
const displayQueued = messages => normalizeActiveTurnTranscriptForDisplay(
  normalizeChatMessagesForDisplay(messages), queuedTurn);
const assertQueuedOrder = (messages, stage) => {
  const visible = displayQueued(messages);
  assert.deepEqual(plain(visible.map(message => message.role)), ['user', 'assistant', 'user'], stage);
  assert.equal(visible.at(-1).id, queuedInput.id, stage);
  assert.equal(visible[1].renderKey ?? visible[1].id, 'queued-assistant-1', stage);
  return visible;
};
assertQueuedOrder(queuedState[queuedSession], 'initial pending guidance');
queuedState = appendAssistantDelta(queuedState, queuedSession, 'queued-assistant-1',
  '环境确认完成', queuedRoute);
const pendingVisible = assertQueuedOrder(queuedState[queuedSession], 'new round while pending');
assert.deepEqual(plain(pendingVisible[1].loopHistory.map(message => message.content)), ['先确认环境']);
assert.deepEqual(plain(normalizeActiveTurnTranscriptForDisplay(queuedState[queuedSession], queuedTurn)
  .map(message => message.role)), ['user', 'assistant', 'user'], 'direct live projection');
queuedState = reconcileOptimisticGuidance(queuedState, queuedSession, queuedInput.id, queuedInput.id);
assertQueuedOrder(queuedState[queuedSession], 'queued receipt');
queuedState = appendToolExecution(queuedState, queuedSession, 'queued-assistant-1', {
  id: 'queued-tool', name: 'terminal', state: 'completed', summary: 'Check Blender', output: 'ok',
  success: true, durationMs: 1, createdAt: queuedRoute.createdAt, contentOffset: 0,
  turnId: queuedTurn, assistantMessageId: queuedRoute.messageId, metadata: {},
});
assert.equal(assertQueuedOrder(queuedState[queuedSession], 'tool completion while queued')[1]
  .toolExecutions.length, 1);

// Pending guidance remains after its own turn, without crossing other turns
// or changing the original transcript facts. Consecutive guidance keeps FIFO.
const anotherGuidance = { ...queuedInput, id: 'queued-guidance-2',
  content: '横屏视频', clientMessageId: 'queued-guidance-2', createdAt: '2026-09-18T10:00:02.500Z',
  metadata: { ...queuedInput.metadata, client_message_id: 'queued-guidance-2' } };
const anotherTurn = { id: 'another-user', role: 'user', content: 'Next request', turnId: 'another-turn',
  createdAt: '2026-09-18T10:00:05Z' };
const multipleQueued = [...queuedState[queuedSession].slice(0, 3), anotherGuidance,
  queuedState[queuedSession][3], anotherTurn];
const originalQueuedIds = plain(multipleQueued.map(message => message.id));
assert.deepEqual(plain(displayQueued(multipleQueued).map(message => message.id)),
  ['queued-user', 'queued-assistant-2', queuedInput.id, anotherGuidance.id, anotherTurn.id]);
assert.deepEqual(plain(multipleQueued.map(message => message.id)), originalQueuedIds);
assertQueuedOrder(queuedState[queuedSession].map(message => message.id === queuedInput.id
  ? { ...message, status: 'failed', metadata: { ...message.metadata, guidance_delivery: 'failed' } }
  : message), 'failed guidance must not move earlier output either');

// Immediate interruption can name a request with no assistant text at all.
// Event order must still seal earlier tool output, even during replay with
// later output already present, and without touching a concurrent Turn.
for (const previousAssistantMessageId of [undefined, 'interrupted-empty-request']) {
  const update={kind:'loop_transition',reason:'turn_guidance_applied',turnId:queuedTurn,
    messageId:'',guidanceMessageId:queuedInput.id,previousAssistantMessageId,
    sequence:30,createdAt:'2026-09-18T10:00:04Z'};
  let interrupted=appendAssistantDelta(queuedState,queuedSession,'queued-assistant-1','After immediate guidance',{
    turnId:queuedTurn,messageId:'immediate-after',sequence:40,createdAt:'2026-09-18T10:00:05Z',
  });
  interrupted={...interrupted,[queuedSession]:[...interrupted[queuedSession],{
    id:'concurrent-output',role:'assistant',turnId:'concurrent-turn',content:'Other work',sequence:29,
  }]};
  interrupted=applyAssistantSegmentBoundary(interrupted,queuedSession,'queued-assistant-1',update);
  const visible=displayQueued(interrupted[queuedSession]);
  assert.deepEqual(plain(visible.map(message=>message.id)),
    ['queued-user','queued-assistant-2',queuedInput.id,'immediate-after','concurrent-output']);
  assert.equal(visible[1].metadata.segment_boundary,'turn_guidance');
  assert.equal(visible[3].metadata?.segment_boundary,undefined);
  assert.equal(visible[4].metadata?.segment_boundary,undefined);
  assert.deepEqual(plain(displayQueued(applyAssistantSegmentBoundary(interrupted,queuedSession,'queued-assistant-1',update)[queuedSession]).map(message=>message.id)),
    plain(visible.map(message=>message.id)),'replayed guidance retains its original cutoff');
}

queuedState = applyAssistantSegmentBoundary(queuedState, queuedSession, 'queued-assistant-1', {
  kind: 'loop_transition', reason: 'turn_guidance_applied', turnId: queuedTurn,
  messageId: '', guidanceMessageId: queuedInput.id, previousAssistantMessageId: queuedRoute.messageId,
  sequence: 30, createdAt: '2026-09-18T10:00:04Z',
});
queuedState = appendAssistantDelta(queuedState, queuedSession, 'queued-assistant-1', '开始生成 fast 视频', {
  turnId: queuedTurn, messageId: 'queued-assistant-3', sequence: 40, createdAt: '2026-09-18T10:00:05Z',
});
const appliedIds = ['queued-user', 'queued-assistant-2', queuedInput.id, 'queued-assistant-3'];
assert.deepEqual(plain(displayQueued(queuedState[queuedSession]).map(message => message.id)), appliedIds,
  'applied guidance separates the sealed prior output from the new response');
queuedState = reconcileOptimisticGuidance(queuedState, queuedSession, queuedInput.id, queuedInput.id);
assert.equal(queuedState[queuedSession].find(message => message.id === queuedInput.id).status, 'sent',
  'a late enqueue receipt must not downgrade already applied guidance');
assert.deepEqual(plain(displayQueued(queuedState[queuedSession]).map(message => message.id)), appliedIds);

console.log('turn guidance contract tests passed');

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}
