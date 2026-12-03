import type { EnvironmentSource } from './runtimeEnvironment.js';
import type { ChildTurnRunner, SubagentPermissionPolicy } from './childTurn.js';
import type { SubagentTaskStore } from './subagentTaskStore.js';
import type { ToolRegistry } from './toolRegistry.js';
import type { ModelMessage, RuntimeEnvironmentSnapshot } from '@cardbush/bush-protocol';
import type { RuntimeConversation, RuntimeConversationsApi } from './runtimeConversations.js';
import type { withToolFailureFacts } from './toolFailureFacts.js';
import type { bindResultDelivery } from './taskResultDelivery.js';
import type { roomWorkspaceFiles } from './roomWorkspaceFiles.js';

/** Versioned API for installed, trusted native plugins. It is not a sandbox. */
export interface RuntimeExtensionApi {
  tools: ToolRegistry;
  withToolFailureFacts?: typeof withToolFailureFacts;
  bindResultDelivery?: typeof bindResultDelivery;
  workspaceAttachments?: typeof roomWorkspaceFiles;
  dataDirectory?: string;
  getToolDefinitions: () => ReturnType<ToolRegistry['definitions']>;
  subagentTasks: SubagentTaskStore;
  runChild: ChildTurnRunner;
  hasActiveTurns: () => boolean;
  permissionPolicy: SubagentPermissionPolicy;
  conversations: RuntimeConversationsApi;
  environment: {
    read(sessionId: string, signal?: AbortSignal): Promise<RuntimeEnvironmentSnapshot>;
    /** Register bounded, read-only status. Never connect, execute tools or return instructions/secrets here. */
    register(name: string, source: EnvironmentSource): () => void;
  };
}

export interface RuntimeExtension {
  id: string;
  features: string[];
  commands: Record<string, (payload: unknown, signal?: AbortSignal) => unknown | Promise<unknown>>;
  dispose?: () => void | Promise<void>;
  /** Appended user context; never rewrites the stable system prefix. */
  conversationContext?: (conversation: RuntimeConversation) => Promise<ModelMessage[]>;
  conversationChanged?: (conversation: RuntimeConversation) => void | Promise<void>;
}

export type RuntimeExtensionFactory = (api: RuntimeExtensionApi) => RuntimeExtension;

export function runtimeExtensionOwner(id: string): string { return `extension:${id}`; }
