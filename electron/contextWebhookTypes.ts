import type { AssistantProfile, BotConnectionStatus, RuntimeSessionTurnRequest } from '@cardbush/bush-protocol' with { 'resolution-mode': 'import' };

export type WebhookBinding = {
  kind: 'assistant'; sessionId: 'personal-assistant'; title: string;
  parent: RuntimeSessionTurnRequest; profile: AssistantProfile; generation: number;
};
export type WebhookRole = { name: string; instructions: string };
export type WebhookRoleBinding = { kind: 'role'; sessionId: 'personal-assistant'; title: string; role: WebhookRole; parent: RuntimeSessionTurnRequest };
export type StoredWebhookBinding = WebhookBinding | WebhookRoleBinding | {
  kind: 'conversation'; sessionId: string; title: string; parent: RuntimeSessionTurnRequest;
} | { kind: 'friends'; sessionId: string; title: string };
export type ContextWebhookConfig = {
  id?: string; name: string; enabled: boolean; url: string;
  headers: Record<string, string>; parameters: Record<string, unknown>; body: unknown;
  incoming: { messageId: string; text: string; senderId: string; conversationId: string };
};
export type ContextWebhookConnection = ContextWebhookConfig & {
  id: string; sessionId: string; kind: 'assistant' | 'role'; role?: WebhookRole; token: string; endpoint: string;
  status: BotConnectionStatus;
  pending: number; lastReceivedAt?: string; lastDeliveredAt?: string; lastError?: string;
};
export type ContextWebhookSnapshot = {
  listening: boolean; host: string; port: number; error?: string; connections: ContextWebhookConnection[];
  pairings: Array<{ requestId: string; name: string; replyUrl: string }>;
  onlineElsewhere: Array<{ id: string; name: string; contextTitle: string }>;
};
export type ContextWebhookApi = {
  command(input: { action: string; [key: string]: unknown }): Promise<unknown>;
};
