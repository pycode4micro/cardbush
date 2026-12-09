import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createProductAgentTurnRequest } from '../dist/index.js';

test('root and inherited child prompts keep target consent, with pairing instructions in the browser guide', async () => {
  const request = createProductAgentTurnRequest({ requestId: 'r', sessionId: 's', turnId: 't', messageId: 'm',
    createdAt: '2026-10-25T01:00:00Z', userText: '用 Edge 查看网页', model: 'fixture', tools: [],
    permissionMode: 'ask_for_approval', planEnabled: false });
  for (const messages of [request.prefixMessages, request.metadata.subagentChildPrefixMessages]) {
    const prompt = messages.map(message => message.content).join('\n');
    assert.match(prompt, /Respect the exact browser tab.*leave connection consent to the user/);
    assert.doesNotMatch(prompt, /\/browser pair|auto-reconnect/);
  }
  const guide = await readFile(new URL('../../../assets/skills/cardbush-docs/references/browser-use.md', import.meta.url), 'utf8');
  assert.match(guide, /无需输入配对码；不要代替用户确认/);
  assert.match(guide, /配对码仅用于手动连接或远程 Agent 配对/);
  assert.match(guide, /相同网址的 Chrome \/ Edge 标签不是同一目标/);
});
