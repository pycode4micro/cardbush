import { isAssistantPageMessage } from '@cardbush/bush-protocol';
import { uiText } from '../../i18n';
import { readUserPrompt, type UserPromptInput } from '@cardbush/bush-protocol';
import { PERSONAL_ASSISTANT_SESSION as sessionId, type ConversationEntry, type AssistantActivitySnapshot } from '@cardbush/bush-protocol';
import { createConversation, type ChatStreamRequest } from '../../backend/api';
import { conversationJournalCommand, readConversationJournal, assistantVoiceMessages } from '../../backend/conversationJournal';
import { prepareRuntimeAgentRequest } from '../../backend/runtimeChat';
import { createRealtimeAgentExecutor } from '../../backend/realtimeAgent';
import { createDesktopRuntimeSession } from '../../runtime-client/ElectronRuntimeSession';
import { readAssistantProfile } from './assistantProfile';
import { splitStreamAttachmentMentions, streamAttachmentsForVision } from '../../shared/chatAttachments';
import { assistantExecutionAttachments } from './assistantAttachments';
import { assistantInputAttachments } from './assistantTimeline';
import { saveAssistantReceipt } from './assistantReadReceipt';
let resetting: Promise<void> | undefined;
let contextVersion = 0;

/** Keep UI, conversational inference and the existing execution Agent independently replaceable. */
export const assistantBackend = {
  ensure: (name: string) => createConversation({ sessionId, title: name, metadata: { personalAssistant: true } }),
  read: (after = 0, language?: string) => readConversationJournal(sessionId, after, language),
  activity: () => conversationJournalCommand<AssistantActivitySnapshot>({
    action: 'activity', sessionId,
  }),
  async react(messageId: string, reaction: import('@cardbush/bush-protocol').AssistantReaction | null) {
    const version = contextVersion;
    const { generation } = await assistantBackend.read();
    if (resetting || version !== contextVersion) throw Error(uiText()('assistantBackend.context_was_reset_send_the_message_again'));
    return conversationJournalCommand<{ reactions: Record<string, import('@cardbush/bush-protocol').AssistantReaction> }>({ action: 'react', sessionId, messageId, reaction, generation });
  },
  async answerPermission(answer: import('@cardbush/bush-protocol').RuntimePermissionAnswer) {
    const runtime = createDesktopRuntimeSession();
    try { return await runtime.answerPermission(answer); }
    finally { runtime.dispose(); }
  },
  contextVersion: () => contextVersion,
  async stop() {
    const { generation } = await assistantBackend.read();
    await conversationJournalCommand({ action: 'stop', sessionId, generation });
  },
  async retry(config: ChatStreamRequest, reportId?: string) {
    if (resetting) throw Error(uiText()('assistantBackend.context_is_being_reset_try_again_shortly'));
    const version = contextVersion;
    const { generation, entries, reportIssues } = await assistantBackend.read();
    const report = reportId && reportIssues?.find(item => item.id === reportId);
    const entry = entries.filter(item => item.role === 'user' && ['text', 'voice'].includes(item.source) &&
      (!reportId || report && report.messageIds.includes(item.id))).at(-1);
    if (reportId ? !report : !entry) throw Error(uiText()('assistantBackend.there_is_no_message_to_retry'));
    const runtime = createDesktopRuntimeSession();
    try {
      const profile = readAssistantProfile();
      const { runtimeRequest: parent } = await prepareRuntimeAgentRequest({ ...config, sessionId, userInput: entry?.content ?? '' }, runtime,
        { turnId: `assistant_${crypto.randomUUID()}`, journalEntries: entries });
      parent.metadata.assistantOutputMode = entry?.source === 'voice' ? 'voice' : 'text';
      if (resetting || version !== contextVersion) throw Error(uiText()('assistantBackend.context_was_reset_send_the_message_again'));
      // Resume the authoritative model history and tool receipts; do not append
      // another user message or replay an already accepted execution task.
      await conversationJournalCommand({ action: 'retry', sessionId, parent, profile, generation, reportId });
    } finally { runtime.dispose(); }
  },
  reset() {
    if (resetting) return resetting;
    contextVersion++;
    return resetting = (async () => {
      await assistantBackend.ensure(readAssistantProfile().name);
      await window.cardbushDesktop?.voice?.realtime?.forgetHistory(sessionId);
      const { generation } = await conversationJournalCommand<{ generation: number }>({ action: 'reset', sessionId });
      saveAssistantReceipt({ generation, id: '', at: '' }, true);
      window.dispatchEvent(new Event('cardbush:assistant-reset'));
    })().finally(() => { resetting = undefined; });
  },
  async send(text: UserPromptInput, config: ChatStreamRequest, spoken: boolean, expectedVersion = contextVersion,
    identity?: Pick<ConversationEntry, 'id' | 'createdAt' | 'replyTo' | 'delivery'>, onDispatch?: () => void) {
    if (resetting) throw Error(uiText()('assistantBackend.context_is_being_reset_send_the_message'));
    if (expectedVersion !== contextVersion) throw Error(uiText()('assistantBackend.context_was_reset_send_the_message_again'));
    let stageStart = performance.now();
    const stageFinished = (stage: string) => {
      const now = performance.now(), durationMs = Math.round(now - stageStart);
      stageStart = now;
      if (durationMs >= 1000) void window.cardbushDesktop?.writeDebugLog?.('assistant-send',
        { messageId: identity?.id, stage, durationMs }).catch(() => undefined);
    };
    const { generation, entries } = await assistantBackend.read();
    stageFinished('journal');
    if (resetting || expectedVersion !== contextVersion) throw Error(uiText()('assistantBackend.context_was_reset_send_the_message_again'));
    // A lost acknowledgement must not duplicate an already admitted message.
    if (identity && entries.some(entry => entry.id === identity.id)) return;
    if (identity?.replyTo && !entries.some(entry => entry.id === identity.replyTo!.messageId && isAssistantPageMessage(entry) && entry.source !== 'task')) throw Error(uiText()('assistantMessage.referenceUnavailable'));
    const runtime = createDesktopRuntimeSession();
    try {
      const prompt = readUserPrompt(text);
      const outbound = { ...splitStreamAttachmentMentions(prompt.text), promptContext: prompt.context };
      const profile = readAssistantProfile();
      const messageId = identity?.id ?? `input-${crypto.randomUUID()}`;
      const attachments = await assistantExecutionAttachments(await assistantInputAttachments(outbound, messageId), profile.targetAgent);
      const input = streamAttachmentsForVision(outbound, config.standardImageInputEnabled === true);
      stageFinished('attachments');
      const { runtimeRequest: parent } = await prepareRuntimeAgentRequest({ ...config, sessionId, userInput: input.userInput,
        promptContext: outbound.promptContext,
        files: profile.targetAgent ? attachments.map(file => file.execution!.path) : input.files, images: input.images, attachments }, runtime,
        { turnId: `assistant_${crypto.randomUUID()}`, journalEntries: entries, stageFinished });
      parent.metadata.assistantOutputMode = spoken ? 'voice' : 'text';
      const entry: ConversationEntry = { id: messageId, role: 'user', content: outbound.displayInput || input.userInput,
        ...(identity?.replyTo ? { replyTo: identity.replyTo } : {}),
        ...(outbound.promptContext ? { promptContext: outbound.promptContext } : {}),
        ...(attachments.length ? { attachments } : {}),
        source: spoken ? 'voice' : 'text', visibility: 'conversation', ...(spoken ? { voiceMode: 'chained' as const } : {}), createdAt: identity?.createdAt ?? new Date().toISOString() };
      if (resetting || expectedVersion !== contextVersion) throw Error(uiText()('assistantBackend.context_was_reset_send_the_message_again'));
      onDispatch?.();
      await conversationJournalCommand({ action: 'turn', sessionId, entry, parent, profile, generation, delivery: identity?.delivery ?? 'insert' });
      stageFinished('admission');
    } finally { runtime.dispose(); }
  },
  voice(prepare: () => Promise<ChatStreamRequest>) {
    const make = (get: () => Promise<ChatStreamRequest>, conversationGeneration?: number) => createRealtimeAgentExecutor(get, () => sessionId,
      { assistant: true, targetAgent: () => readAssistantProfile().targetAgent, conversationGeneration });
    const agent = make(prepare);
    agent.pin = async target => {
      const config = await prepare(), { generation, entries } = await assistantBackend.read(), executor = make(async () => config, generation);
      // A call started just after reset must not seed the old view's cached history.
      const pinned = { ...target, agent: executor, contextGeneration: generation,
        ...assistantVoiceMessages(entries, sessionId) };
      return { ...pinned, refresh: () => {
        const fresh = target.refresh?.();
        return fresh && fresh.contextGeneration === generation ? { ...fresh, agent: executor } : pinned;
      } };
    };
    return agent;
  },
};
