export interface UsageContext {
  turnId?: string;
  parentSessionId?: string;
  parentTurnId?: string;
  taskId?: string;
  teamRunId?: string;
  requestId?: string;
  accountRef?: string;
  source?: 'openai_api' | 'chatgpt' | 'custom';
  stage?: 'generation' | 'maintenance';
  outcome?: 'streaming' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  dispatches?: number;
  webSearches?: number;
  serviceTier?: string;
  cacheWriteTokens?: number;
}

export interface UsageRecord extends UsageContext {
  /** One actual provider stream invocation, independent of Turn/request reuse. */
  id: string;
  sessionId: string;
  model: string;
  recordedAt: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export interface UsageStatistics {
  costs: {
    priced: number;
    unpriced: number;
    missing: number;
    partial: number;
    writes?: number;
    low: number;
    high: number;
    tools: number;
    recent: Array<{
      id: string; model: string; source: string; maintenance: boolean; latest: string;
      receipts: number; missing: number; tokens: number; priced: number; low: number; high: number;
    }>;
  };
  startedAt: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  promptCacheHitTokens: number;
  promptCacheMissTokens: number;
  requestCount: number;
  conversationCount: number;
  activeDays: number;
  longestStreak: number;
  activity: Array<{ date: string; tokens: number; requests: number }>;
}
