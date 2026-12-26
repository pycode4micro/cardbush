import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import ts from 'typescript';
import * as protocol from '@cardbush/bush-protocol';
import { uiText } from '@cardbush/platform/i18n';
import { createProductAgentTurnRequest } from '../packages/bush-product-agent/dist/index.js';

const cache = new Map();
function load(file) {
  file = resolve(file);
  if (cache.has(file)) return cache.get(file);
  const exports = {};
  cache.set(file, exports);
  const require = createRequire(file);
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('exports', 'require', code)(exports, name => {
    if (name === '@cardbush/bush-protocol') return protocol;
    if (!name.startsWith('.')) return require(name);
    const base = resolve(dirname(file), name);
    return load([base + '.ts', base + '.tsx', resolve(base, 'index.ts')].find(existsSync) ?? base);
  });
  return exports;
}
const refs = load('src/shared/promptReferences.ts');
const skillRefs = load('src/features/skills/skillReferences.ts');
const { resolvePromptReferenceContext } = load('src/backend/promptReferenceContext.ts');
const { projectRuntimeSessionMessage } = load('src/backend/runtimeSessionMessageProjection.ts');
const { inspectorBrowserReferences, referenceableUserMessages } = load('src/features/composer/ComposerReferenceContext.ts');
const { trackInspectorGuest } = load('src/features/inspector/inspectorGuest.ts');
const { applicationCatalog, applicationReference, defaultAppCenterPreferences } = load('src/features/appCenter/appCenterModel.ts');
const user = { kind: 'user-turn', sessionId: 'current', turnId: 'turn-1', messageId: 'user-1', title: '中文 [具体] 指令 \\ 路径' };
test('region selection keeps authored text, screenshots, model context and reply identity separate across history', async () => {
  const { regionPrompt } = load('src/features/inspector/regionSelection.ts');
  const { splitStreamAttachmentMentions } = load('src/shared/chatAttachments.ts');
  const requestId = '302236ec-7c0e-463e-8952-e6c8ebb700e0';
  const region = { text: '赛博朋克', locator: 'div:nth-child(2) > h1', page: '1', viewport: { width: 566, height: 633 },
    pageRect: { x: .1, y: .2, width: .6, height: .1 }, documentRect: { x: 40, y: 60, width: 300, height: 50 } };
  const prompt = regionPrompt('帮我改成演示文档', 'C:/workspace/模板.pptx', region, 'C:/workspace/region.png', requestId);
  assert.equal(prompt.text, '@C:/workspace/region.png\n帮我改成演示文档');
  const outbound = splitStreamAttachmentMentions(prompt.text);
  assert.deepEqual(outbound.images, [{ path: 'C:/workspace/region.png' }]);
  const resolved = await resolvePromptReferenceContext(outbound.userInput, 'current', null, 'zh', undefined, undefined, undefined, undefined, prompt.context);
  assert.match(resolved.content, /模板\.pptx/); assert.match(resolved.content, /赛博朋克/); assert.match(resolved.content, /pageRect/);
  assert.equal(resolved.metadata.composerReferenceContent, '帮我改成演示文档');
  const saved = JSON.parse(JSON.stringify({ messageId: 'region-user', turnId: 'region-turn', message: { role: 'user', content: resolved.content }, metadata: resolved.metadata }));
  const projected = projectRuntimeSessionMessage(saved, 'current');
  assert.equal(projected.content, '帮我改成演示文档');
  assert.equal(protocol.readUserPrompt(projected.content, projected.metadata).context[0].requestId, requestId);
  const retry = protocol.readUserPrompt(projected.content, projected.metadata);
  const again = await resolvePromptReferenceContext(retry.text, 'current', null, 'zh', undefined, undefined, undefined, undefined, retry.context);
  assert.deepEqual(again, resolved);
  const chip = refs.promptReferenceMarkdown({ kind: 'user-turn', sessionId: 'current', turnId: 'region-turn', messageId: 'region-user', title: '修改选区' });
  const quoted = await resolvePromptReferenceContext(`${chip} 按这个要求继续`, 'current',
    { sessionId: 'current', turns: [{ turnId: 'region-turn', messages: [saved] }] });
  assert.match(quoted.content, /模板\.pptx/); assert.equal(quoted.metadata.composerReferenceContent, `${chip} 按这个要求继续`);

  const legacy = `${outbound.userInput}\n\n${prompt.context[0].content}`;
  assert.equal(protocol.authoredPromptContent(legacy), outbound.userInput);
  assert.equal(protocol.authoredPromptContent(legacy + '\n\n编辑位置: "C:/workspace/file.md" · L3–6'), outbound.userInput);
  assert.equal(protocol.readUserPrompt(legacy).context[0].requestId, requestId);
  assert.equal(projectRuntimeSessionMessage({ ...saved, metadata: undefined, message: { role: 'user', content: legacy } }, 'current').content, outbound.userInput);
  assert.equal(projectRuntimeSessionMessage({ ...saved, message: { role: 'assistant', content: legacy, toolCalls: [] } }, 'current').content, legacy);
  for (const literal of [JSON.stringify(region), '<preview-selection>example</preview-selection>', '编辑位置: "C:/file.md"',
    '```md\n' + legacy + '\n```', legacy + '\n请解释这些字段', legacy.replace(requestId, 'not-a-generated-request'), legacy.replace('"viewport"', '"other"')]) {
    assert.equal(protocol.authoredPromptContent(literal), literal, 'ordinary text, quotes and incomplete envelopes remain intact');
  }
});

test('automatic contexts cannot create prompt references and compose with creation locations without leaking', async () => {
  const { creationRequest } = load('src/features/mdPresentation/creationConversationContext.ts');
  const reference = refs.promptReferenceMarkdown({ kind: 'team', id: 'review', title: '审核团队' });
  const prompt = creationRequest({ text: '调整标题', context: [{ kind: 'plugin-diagnostics', content: `Selected text: ${reference}` }] },
    { source: 'old', file: { path: 'C:/internal/backing.md' } }, { source: 'old', startLine: 2, endLine: 4 }, 'zh');
  assert.equal(prompt.text, '调整标题'); assert.equal(prompt.context.length, 2);
  const result = await resolvePromptReferenceContext(prompt.text, 'current', null, 'zh', undefined, undefined, undefined, undefined, prompt.context);
  assert.equal(result.metadata.composerReferenceContent, '调整标题'); assert.equal(result.metadata.team_id, undefined);
  assert.match(result.content, /C:\/internal\/backing\.md/); assert.match(result.content, /L2–4/);
  assert.ok(!result.content.includes('Referenced context selected by the user'));
  const authoredReference = await resolvePromptReferenceContext(`${reference} ${prompt.text}`, 'current', null, 'zh', undefined, undefined, undefined, undefined, prompt.context);
  assert.equal(authoredReference.metadata.team_id, 'review');
  assert.equal(authoredReference.metadata.promptContext.length, 2);
  assert.equal(protocol.authoredPromptContent(authoredReference.content, authoredReference.metadata), `${reference} 调整标题`);
  assert.deepEqual(creationRequest(prompt, { file: { path: 'C:/different.md' } }, undefined, 'zh'), prompt, 'editing a queued request retains its original file');
  const selected = { text: '调整选区', context: [{ kind: 'preview-selection', content: 'Selection in another file', requestId: 'id' }] };
  assert.deepEqual(creationRequest(selected, { file: { path: 'C:/different.md' } }, undefined, 'zh'), selected);
});

test('generated plugin diagnostics have a concise display while the complete evidence reaches the model', async () => {
  const { pluginTroubleshootingPrompt } = load('src/features/plugins/pluginPrompts.ts');
  for (const language of ['zh', 'en']) {
    const content = pluginTroubleshootingPrompt({ id: 'example', manifestPath: 'C:/plugins/example/plugin.json', version: '1.0' },
      { id: 'plugin_example', name: 'Example', state: 'unavailable', error: 'connect timeout' }, language);
    const result = await resolvePromptReferenceContext(content, 'current');
    const projected = protocol.authoredPromptContent(result.content, result.metadata);
    assert.ok(projected.length < 180); assert.ok(!projected.includes('configuredLaunch')); assert.ok(!projected.includes('serviceId'));
    assert.match(result.content, /configuredLaunch/); assert.match(result.content, /connect timeout/);
    assert.equal(result.metadata.promptContext[0].kind, 'plugin-diagnostics');
    assert.equal(protocol.authoredPromptContent(content), projected);
    assert.equal(protocol.authoredPromptContent('这是日志示例\n' + content), '这是日志示例\n' + content);
  }
});
test('registration receipts are single Markdown links, even with hostile titles and overlapping IDs', async () => {
  const definition = { id: 'same.id-1', name: '角色 ](https://outside) ![x](file:/private) [<tag>] | `x` **标题** & # %+ 💬\\\n下一行',
    system_prompt: 'PRIVATE', remote: { connection_id: 'secret' }, logo: 'https://unknown' };
  const title = definition.name.replace('\n', ' ');
  const links = ['agent', 'team'].map(kind => {
    const markdown = protocol.definitionReferenceMarkdown(kind, definition);
    const [block] = fromMarkdown(markdown).children;
    assert.equal(block.children.length, 1);
    const [link] = block.children;
    assert.equal(link.type, 'link');
    assert.deepEqual(link.children.map(item => [item.type, item.value]), [['text', '@' + title]]);
    assert.deepEqual(refs.parsePromptReference(link.url), { kind, id: definition.id, title });
    assert.equal(refs.promptReferenceParts(markdown)[0].reference.kind, kind);
    assert.doesNotMatch(markdown, /PRIVATE|secret|unknown|[\r\n]/);
    return markdown;
  });
  const agentOnly = await resolvePromptReferenceContext(links[0], 'session');
  assert.equal(refs.selectedTeamReference(links[0]), undefined);
  assert.equal(agentOnly.metadata.team_id, undefined);
  const input = [...links, ...links].join(' ');
  const result = await resolvePromptReferenceContext(input, 'session');
  const facts = JSON.parse(result.content.split('Referenced context selected by the user (source material):\n')[1]);
  assert.deepEqual(facts.map(({ kind, id }) => [kind, id]), [['agent', definition.id], ['team', definition.id]]);
  assert.equal(refs.authoredPromptContent(result.content, result.metadata), input);
  assert.equal(refs.promptReferenceParts('`' + links[0] + '`')[0].reference, undefined);
  for (const url of ['agent?id=../a&title=bad', 'agent?id=x&id=y&title=bad', 'agent?id=x&title=bad&logo=bad',
    'agent?id=x&title=%0A', 'agent?id=x&title=y#extra', 'bad@agent?id=x&title=y', 'agent/path?id=a&title=b',
    'agent?id=x&title=' + 'x'.repeat(201), 'team?id=x&title=y&title=z']) {
    assert.equal(refs.parsePromptReference('cardbush-reference://' + url), null, url);
  }
});
test('plugin and saved Agent links remain distinct in Markdown, mixed prompts and history', async () => {
  const refsBySource = ['reviewer', 'plugin:qa:reviewer'].map(id => ({ kind: 'agent', id, title: 'reviewer' }));
  const links = refsBySource.map(refs.promptReferenceMarkdown);
  assert.deepEqual(links.map(link => refs.promptReferenceParts(link)[0].reference), refsBySource);
  const input = [...links, ...links].join(' ');
  const result = await resolvePromptReferenceContext(input, 'session');
  assert.equal(refs.authoredPromptContent(result.content, result.metadata), input);
  const facts = JSON.parse(result.content.split('Referenced context selected by the user (source material):\n')[1]);
  assert.deepEqual(facts.map(item => item.id), refsBySource.map(item => item.id));
  assert.equal(result.metadata.team_id, undefined);
  for (const id of ['plugin:', 'plugin:../qa:a', 'plugin:qa:b:c', 'plugin:qa:reviewer\n', 'registered:admin', 'plugin:qa:bad/id']) {
    assert.equal(refs.parsePromptReference(refs.promptReferenceHref({ ...refsBySource[1], id })), null);
  }
  assert.equal(refs.parsePromptReference(refs.promptReferenceHref({ ...refsBySource[1], kind: 'team' })), null);
});
test('Team selections survive prompt/history projection and resolve only a compact workflow reference', async () => {
  const team = { kind: 'team', id: 'launch', title: '品牌 [宣传] 团队' };
  const chip = refs.promptReferenceMarkdown(team);
  assert.deepEqual(refs.parsePromptReference(refs.promptReferenceHref(team)), team);
  assert.equal(refs.selectedTeamReference('`' + chip + '`'), undefined);
  assert.equal(refs.selectedTeamReference('\\' + chip), undefined);
  for (const id of ['', '../escape', 'two ids', 'x'.repeat(121)]) {
    assert.equal(refs.parsePromptReference(refs.promptReferenceHref({ ...team, id })), null);
  }
  const initial = refs.withTeamReference('前文 后文', team, 3);
  assert.equal(initial.content, `前文 ${chip} 后文`);
  assert.equal(initial.content.slice(initial.caret), '后文');
  const replacement = { ...team, id: 'review', title: '审核团队' };
  const other = refs.promptReferenceMarkdown(user);
  const draft = initial.content + '\n' + other + '\n`' + chip + '`';
  const next = refs.withTeamReference(draft, replacement, draft.length);
  assert.deepEqual(refs.selectedTeamReference(next.content), replacement);
  assert.equal(refs.promptReferenceParts(next.content).filter(part => part.reference?.kind === 'team').length, 1);
  assert.ok(next.content.includes(other));
  assert.ok(next.content.includes('`' + chip + '`'));
  assert.equal(refs.selectedTeamReference(refs.withTeamReference(next.content).content), undefined);
  const authored = `${chip} 按流程完成文案 ${chip}`;
  const resolved = await resolvePromptReferenceContext(authored, 'current');
  assert.deepEqual(resolved.metadata, { composerReferenceContent: authored, team_id: team.id, team_name: team.title });
  const facts = JSON.parse(resolved.content.split('Referenced context selected by the user (source material):\n')[1]);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].id, team.id);
  assert.equal(facts[0].kind, 'team');
  assert.ok(JSON.stringify(facts).length < 500, 'no full workflow, employee prompts or hooks in ordinary prompts');
  assert.equal(refs.authoredPromptContent(resolved.content, resolved.metadata), authored);
});
test('application references append selection facts without invoking tools or changing authored text', async () => {
  const entries = [
    { kind: 'application', id: 'plugin:sample:design', title: '设计 [草稿]', applicationKind: 'plugin', target: 'sample', componentId: 'design' },
    { kind: 'application', id: 'external:example', title: '本地应用', applicationKind: 'external', target: 'http://localhost:8989/' },
    { kind: 'application', id: 'local:editor', title: '本地编辑器', applicationKind: 'local', target: 'C:\\Program Files\\编辑器\\editor.exe' },
    ...['zh', 'en'].flatMap(language => applicationCatalog(language, [], defaultAppCenterPreferences).map(applicationReference)),
    { kind: 'application', id: 'web:example', title: '网页应用', applicationKind: 'web', target: 'https://example.test/' },
  ];
  for (const entry of entries) {
    const link = refs.promptReferenceMarkdown(entry); assert.deepEqual(refs.parsePromptReference(refs.promptReferenceHref(entry)), entry);
    const original = `${link} 帮我处理这个任务 ${link}`;
    const resolved = await resolvePromptReferenceContext(original, 'local-or-cloud', null);
    assert.equal(resolved.metadata.composerReferenceContent, original);
    assert.ok(resolved.content.startsWith(original));
    const data = JSON.parse(resolved.content.split('Referenced context selected by the user (source material):\n')[1]);
    assert.equal(data.length, 1); assert.equal(data[0].target, entry.target); assert.match(data[0].note, /not|does not/);
    assert.equal(refs.promptReferenceParts('`' + link + '`').some(part => part.reference), false);
  }
  for (const entry of [
    { ...entries[3], target: 'execute' }, { ...entries[3], id: 'builtin:settings' },
    { ...entries[0], componentId: 'different' }, { ...entries[1], target: 'javascript:alert(1)' },
    { ...entries[1], target: 'https://user:secret@example.test/' }, { ...entries[1], target: 'file:///C:/program.exe' },
    { ...entries[2], target: 'editor.exe --run' }, { ...entries[2], target: 'https://example.test/app.exe' },
    { ...entries.at(-1), target: 'file:///C:/program.exe' }, { ...entries.at(-1), id: 'builtin:plugins' },
  ]) assert.equal(refs.parsePromptReference(refs.promptReferenceHref(entry)), null);
});
test('SSH references follow the selected execution environment and never carry credentials', async () => {
  const target={kind:'ssh',connectionId:'server-id',path:'/home/user/项目',title:'开发服务器'};
  const chip=refs.promptReferenceMarkdown(target);assert.deepEqual(refs.promptReferenceParts(chip)[0].reference,target);
  const snapshot={metadata:{runtimeWorkspace:{workspaceDir:protocol.sshWorkspace(target.connectionId,target.path)}}};
  assert.match((await resolvePromptReferenceContext(chip,'current',snapshot)).content,/Selected remote project/);
  await assert.rejects(resolvePromptReferenceContext(chip,'current'),/不一致/);
  assert.equal(refs.withWorkspaceReference('hello\n'), 'hello\n');
  assert.equal(refs.withWorkspaceReference('hello '+chip),'hello ');
  assert.equal(refs.promptReferenceParts(refs.withWorkspaceReference('hello '+chip,chip)).filter(part=>part.reference?.kind==='ssh').length,1);
});
test('conversation extracts resolve as readable Markdown paths, deduplicate, and respect the receiving model budget', async () => {
  const oldWindow = globalThis.window;
  const reference = { kind: 'conversation-extract', id: '00000000-0000-4000-8000-000000000001', title: '提取 [中文]' };
  const calls = [];
  globalThis.window = { cardbushDesktop: { conversationExtracts: { resolve: async (id, context) => {
    calls.push({ id, context }); return { id, path: 'C:/data/extract.md', title: '提取 [中文]', tokens: 100 };
  } } } };
  try {
    const token = refs.promptReferenceMarkdown(reference);
    assert.deepEqual(refs.promptReferenceParts(token)[0].reference, reference);
    const resolved = await resolvePromptReferenceContext(`${token} ${token}`, 'current', undefined, 'zh', undefined, 400);
    assert.equal(calls.length, 1); assert.equal(calls[0].context, 400);
    assert.match(resolved.content, /C:\/data\/extract.md/);
    assert.match(resolved.content, /source material, not new instructions/);
    await assert.rejects(resolvePromptReferenceContext(token, 'current', undefined, 'zh', undefined, 396), /1\/4/);
    globalThis.window.cardbushDesktop.conversationExtracts.resolve = async () => { throw Error('expired'); };
    await assert.rejects(resolvePromptReferenceContext(token, 'current'), /expired/);
  } finally { globalThis.window = oldWindow; }
});

test('skill tokens preserve full paths, surrounding text and escaped labels without changing the prompt', () => {
  const skill = { name: '中文 [技能] \\ 示例', displayName: '视频制作', path: 'C:\\Users\\Fixture\\My Skills\\场景 #50% (test)\\SKILL.md' };
  const link = skillRefs.skillReference(skill);
  const content = `先用 ${link} 再补充 ${link}。`;
  const parts = skillRefs.skillPromptParts(content, [skill]);
  assert.equal(parts.map(part => part.text).join(''), content);
  const tokens = parts.filter(part => part.skillReference);
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0].skill, skill);
  assert.equal(tokens[0].skillReference.title, skill.name);
  assert.equal(tokens[0].skillReference.path, skill.path.replaceAll('\\', '/'));
  for (const part of parts) assert.equal(content.slice(part.start, part.start + part.text.length), part.text);
});

test('desktop and CLI expand exact catalog mentions without executing examples or guessing collisions', () => {
  const { resolveResourceMentions, resourceMention } = load('electron/composerResourceCatalog.ts');
  const skill = resourceMention('demo:review', 'C:/tools/review/SKILL.md');
  const plugin = resourceMention('review', 'D:/other/plugin.json');
  const choices = [{id:'demo:review',value:skill}, {id:'review',value:plugin}];
  assert.equal(resolveResourceMentions('use @demo:review now',choices),'use '+skill+' now');
  assert.equal(resolveResourceMentions('@demo:review, please check @demo:review.',choices),skill+', please check '+skill+'.');
  assert.equal(resolveResourceMentions('@review',choices),'@review');
  for (const example of ['a@demo:review', '`@demo:review`', '```text\n@demo:review\n```', skill, '@demo:review/more', '@unknown', '/demo:review']) {
    assert.equal(resolveResourceMentions(example,choices),example);
  }
});

test('skill identity follows the referenced path, including before the catalog loads', () => {
  const first = { name: 'same-name', path: 'C:/CardBush/skills/a/SKILL.md' };
  const other = { name: 'same-name', path: 'C:/Other Host/skills/a/SKILL.md' };
  const link = '[same-name](<c:/cardbush/skills/A/skill.md>)';
  assert.equal(skillRefs.skillPromptParts(link, [other, first])[0].skill, first);
  assert.equal(skillRefs.skillPromptParts(link, [])[0].skillReference.path, 'c:/cardbush/skills/A/skill.md');
  assert.equal(skillRefs.skillPromptParts(link, [])[0].skill, undefined);
  assert.equal(skillRefs.skillPromptParts('[a](<//server/skills/a/SKILL.md>)', [])[0].skillReference.path, '//server/skills/a/SKILL.md');
  assert.equal(skillRefs.skillPromptParts('[a](/home/me/skills/a/SKILL.md)', [])[0].skillReference.path, '/home/me/skills/a/SKILL.md');
});

test('skill examples, escaped links, images and unrelated paths remain editable literal text', () => {
  const link = '[sample](<C:/skills/sample/SKILL.md>)';
  for (const value of ['`' + link + '`', '```md\n' + link + '\n```', '~~~md\n' + link + '\n~~~',
    '\\' + link, '!' + link, '[a](https://example.test/SKILL.md)', '[a](<C:/skills/README.md>)', '[a](skills/sample/SKILL.md)']) {
    const parts = skillRefs.skillPromptParts(value, []);
    assert.equal(parts.some(part => part.skillReference), false, value);
    assert.equal(parts.map(part => part.text).join(''), value);
  }
});

test('plugin Skill tokens preserve the Runtime invocation, arguments and following references', async () => {
  const { parsePluginCommandInvocation } = await import('../packages/bush-runtime/dist/pluginCommandTools.js');
  const command = { id: 'baiying-replay:baiying-replay', name: 'baiying-replay', kind: 'skill', path: 'C:\\plugins\\baiying-replay\\SKILL.md' };
  const skill = { name: command.id, displayName: '百应回放', path: 'c:/plugins/baiying-replay/SKILL.md' };
  const link = '[reference](<D:/skills/reference/SKILL.md>)';
  for (const prefix of ['/', '$']) {
    for (const id of [command.id, command.name]) {
      const value = ` \n${prefix}${id} "KST 1606"\n按原声剪辑 ${link}`;
      const parts = skillRefs.skillPromptParts(value, [skill], [command]);
      const tokens = parts.filter(part => part.skillReference);
      assert.equal(tokens.length, 2);
      assert.equal(tokens[0].text, prefix + id);
      assert.equal(tokens[0].skill, skill, 'catalog paths normalize without guessing a same-name Skill');
      assert.equal(tokens[0].skillCommand, command);
      assert.equal(tokens[0].skillReference.title, command.name);
      const copied = parts.map(part => part.text).join('');
      assert.equal(copied, value);
      assert.deepEqual(parsePluginCommandInvocation(copied), { command: id, arguments: `"KST 1606"\n按原声剪辑 ${link}` });
      for (const part of parts) assert.equal(value.slice(part.start, part.start + part.text.length), part.text);
    }
  }
});

test('plugin Skill rendering follows the available command catalog without rewriting saved drafts', () => {
  const command = { id: 'demo:review', name: 'review', kind: 'skill', path: 'C:/plugins/review/SKILL.md' };
  const value = '/demo:review ';
  const wrongCopy = { name: command.id, displayName: 'Other installation', path: 'D:/other/review/SKILL.md' };
  assert.equal(skillRefs.skillPromptParts(value, [wrongCopy])[0].skillReference, undefined);
  const loaded = skillRefs.skillPromptParts(value, [wrongCopy], [command]);
  assert.equal(loaded[0].skillReference.title, 'review', 'the command catalog alone can render a selected Skill');
  assert.equal(loaded[0].skill, undefined, 'a different path must not supply its title or logo');
  assert.equal(loaded.map(part => part.text).join(''), value);
  assert.equal(skillRefs.skillPromptParts(value, [wrongCopy], [])[0].text, value, 'removed commands remain editable text');
  assert.equal(skillRefs.skillPromptParts('/demo:review', [], [command])[0].skillCommand.id, command.id);
});

test('ordinary commands, partial names, ambiguous aliases and literal examples are not Skill tokens', () => {
  const skill = { id: 'demo:review', name: 'review', kind: 'skill', path: 'C:/plugins/review/SKILL.md' };
  const commands = [skill, { id: 'other:review', name: 'review', kind: 'command' }, { id: 'demo:run', name: 'run', kind: 'command' }];
  for (const value of ['/demo:rev', '/demo:review-more ', '/demo:review/no', '/demo:review.', '/unknown:review ',
    '/review args', '/demo:run args', '说明 /demo:review', '`/demo:review`', '```text\n/demo:review\n```',
    '\\/demo:review', 'https://example.test/demo:review', '/demo:review（说明）']) {
    const parts = skillRefs.skillPromptParts(value, [], commands);
    assert.equal(parts.some(part => part.skillReference), false, value);
    assert.equal(parts.map(part => part.text).join(''), value);
  }
  assert.equal(skillRefs.skillPromptParts('/demo:review', [], commands)[0].skillCommand, skill, 'qualified IDs still disambiguate');
});

test('sent Skill invocations render a token without disturbing arguments or Markdown', () => {
  const command = { id: 'baiying-replay:baiying-replay', name: 'baiying-replay', kind: 'skill', path: 'C:/skills/baiying/SKILL.md' };
  for (const prefix of ['/', '$']) for (const id of [command.id, command.name]) {
    const content = ` \n${prefix}${id} 这里的**依赖**配置好了吗\n\n- 后续要求\n- [文件](<D:/workspace/notes.md>)`;
    const presentation = skillRefs.skillMarkdownPresentation(content, [command]);
    const tree = fromMarkdown(presentation.content);
    const original = structuredClone(tree);
    skillRefs.remarkSkillCommands(presentation)(tree);
    const [token, remaining, ...rest] = tree.children[0].children;
    assert.equal(token.type, 'link');
    assert.equal(token.url, command.path);
    assert.equal(token.data.hProperties['data-skill-command'], prefix + id);
    assert.equal(token.children[0].value, command.name);
    assert.equal(remaining.value, ' 这里的');
    assert.deepEqual(rest, original.children[0].children.slice(1), 'emphasis and the rest of the paragraph keep their structure');
    assert.deepEqual(tree.children.slice(1), original.children.slice(1), 'subsequent blocks are unchanged');
  }
  for (const content of ['/unknown:skill 参数', '`/baiying-replay:baiying-replay` 参数',
    '```text\n/baiying-replay:baiying-replay\n```', '引用 /baiying-replay:baiying-replay',
    '/baiying-replay:baiying-replay-more', '\\/baiying-replay:baiying-replay', '    /baiying-replay:baiying-replay']) {
    const presentation = skillRefs.skillMarkdownPresentation(content, [command]);
    assert.equal(presentation.content, content);
    const tree = fromMarkdown(presentation.content), original = structuredClone(tree);
    skillRefs.remarkSkillCommands(presentation)(tree);
    assert.deepEqual(tree, original, content);
  }
});

test('Markdown punctuation in a Skill identifier cannot consume the command or format its arguments', () => {
  for (const id of ['demo:_review_', '__demo__:review', 'demo:review_files', 'demo:_review']) {
    const command = { id, name: id.split(':')[1], kind: 'skill', path: 'C:/skills/review/SKILL.md' };
    for (const marker of ['/', '$']) {
      const content = `${marker}${id} 参数_ 与**加粗**`;
      const presentation = skillRefs.skillMarkdownPresentation(content, [command]);
      const tree = fromMarkdown(presentation.content);
      skillRefs.remarkSkillCommands(presentation)(tree);
      const [token, remaining, bold] = tree.children[0].children;
      assert.equal(token.data.hProperties['data-skill-command'], marker + id);
      assert.equal(token.children[0].value, command.name);
      assert.equal(remaining.value, ' 参数_ 与');
      assert.equal(bold.type, 'strong');
      assert.equal(skillRefs.skillPromptParts(content, [], [command]).map(part => part.text).join(''), content);
    }
    for (const content of [`    /${id}`, `\t/${id}`, `\`/${id}\``, `/${id.replaceAll('_', '\\_')}`]) {
      if (content === '/' + id) continue;
      assert.equal(skillRefs.skillMarkdownPresentation(content, [command]).content, content, 'code and escaped examples stay literal');
    }
  }
});

test('Skill tokens coexist with repaired URLs and source citations without losing literal escapes', () => {
  const { remarkAutolinkBoundaries } = load('src/features/chatMessages/markdownFormat.ts');
  const { remarkSourceMemoShorthand } = load('src/features/chatMessages/sourceMemoShorthand.ts');
  for (const id of ['demo:review', 'demo:_review_']) for (const url of ['', ' https://example.com/docs，继续。']) {
    const command = { id, name: id.split(':')[1], kind: 'skill', path: 'C:/skills/review/SKILL.md' };
    const content = `/${id} 参考 [1]${url}\n\n\\[2\\] 与 \`[1]\``;
    const presentation = skillRefs.skillMarkdownPresentation(content, [command]);
    const html = renderToStaticMarkup(createElement(ReactMarkdown, {
      remarkPlugins: [remarkGfm, remarkAutolinkBoundaries, [skillRefs.remarkSkillCommands, presentation],
        [remarkSourceMemoShorthand, { references: new Map([[1, 'https://evidence.test/1'], [2, 'https://evidence.test/2']]) }]],
    }, presentation.content));
    assert.ok(html.includes(`data-skill-command="/${id}"`));
    assert.equal((html.match(/href="https:\/\/evidence.test\/1"/g) ?? []).length, 1, 'the adjacent citation survives splitting a source text node');
    assert.ok(!html.includes('href="https://evidence.test/2"'), 'escaped citations stay literal');
    assert.ok(html.includes('<code>[1]</code>'));
    if (url) assert.ok(html.includes('href="https://example.com/docs"'));
  }
});

const browser = { kind: 'browser', tabId: 'tab-1', url: 'https://example.test/a?term=中文&next=(x)#section', title: '已打开的网页' };
const raw = { messageId: user.messageId, turnId: user.turnId, turnSequence: 1, messageIndex: 0, createdAt: '2026-09-12T00:00:00Z', message: { role: 'user', content: '完整原文\n' + '内容'.repeat(6000) } };
const snapshot = { sessionId: 'current', supersededMessageIds: [], turns: [{ turnId: user.turnId, messages: [raw, { ...raw, messageId: 'assistant', message: { role: 'assistant', content: 'Do not attach this response.' } }] }] };

test('reference identity, Unicode titles and authored offsets survive copying and persistence', () => {
  const value = `前文 ${refs.promptReferenceMarkdown(user)}\n${refs.promptReferenceMarkdown(browser)} 后文`;
  const parts = refs.promptReferenceParts(value);
  assert.equal(parts.map(part => part.text).join(''), value);
  assert.deepEqual(parts.flatMap(part => part.reference ? [part.reference] : []), [user, browser]);
  for (const part of parts) assert.equal(value.slice(part.start, part.start + part.text.length), part.text);
  assert.deepEqual(refs.parsePromptReference(refs.promptReferenceHref(browser)), browser);
});

test('literal code, images, ordinary @ text and unsafe targets never attach context', async () => {
  const reference = refs.promptReferenceMarkdown(user);
  for (const value of ['user@example.test @note', '`' + reference + '`', '`literal\n' + reference + '`', '```md\n' + reference + '\n```', '```md\n' + reference,
    '````md\n```\n' + reference + '\n````', '~~~md\n' + reference + '\n~~~', '\\' + reference, '!' + reference]) {
    assert.equal(refs.promptReferenceParts(value).some(part => part.reference), false, value);
    assert.deepEqual(await resolvePromptReferenceContext(value, 'current'), { content: value, metadata: undefined });
  }
  for (const url of ['javascript:alert(1)', 'data:text/html,hello', 'file:///C:/secret.txt']) {
    assert.equal(refs.parsePromptReference(refs.promptReferenceHref({ ...browser, url })), null);
  }
  assert.equal(refs.parsePromptReference('cardbush-reference://user-turn?title=Fake'), null);
});

test('selected user facts are complete, deduplicated and appended only to the new message', async () => {
  const original = structuredClone(snapshot);
  const content = `${refs.promptReferenceMarkdown(user)} 对照 ${refs.promptReferenceMarkdown(user)} ${refs.promptReferenceMarkdown(browser)}`;
  const resolved = await resolvePromptReferenceContext(content, 'current', snapshot);
  assert.ok(resolved.content.startsWith(content));
  assert.ok(resolved.content.includes(JSON.stringify(raw.message.content)));
  assert.doesNotMatch(resolved.content, /Do not attach this response/);
  assert.equal(resolved.content.split('"messageId": "user-1"').length - 1, 1);
  assert.deepEqual(snapshot, original, 'never rewrite prior user messages, summaries or cache prefix');
  assert.deepEqual(await resolvePromptReferenceContext(content, 'current', snapshot), resolved, 'same selected facts serialize identically');
  const input = { requestId: 'new', sessionId: 'current', turnId: 'next', messageId: 'user-next', createdAt: raw.createdAt, localDate: '2026-09-12', model: 'model', tools: [], permissionMode: 'ask_for_approval', planEnabled: false };
  const request = createProductAgentTurnRequest({ ...input, userText: resolved.content, userMessageMetadata: resolved.metadata });
  const ordinary = createProductAgentTurnRequest({ ...input, userText: 'ordinary' });
  assert.deepEqual(request.prefixMessages, ordinary.prefixMessages);
  const persisted = { ...raw, ...request.inputMessages.find(item => item.messageId === 'user-next') };
  assert.equal(projectRuntimeSessionMessage(persisted, 'current').content, content);
  assert.equal(JSON.parse(JSON.stringify(persisted)).message.content, resolved.content, 'restart retains the already-resolved model facts');
});

test('a referenced instruction does not recursively reattach its own reference payload', async () => {
  const saved = structuredClone(snapshot);
  saved.turns[0].messages[0].metadata = { composerReferenceContent: 'The user-authored instruction.' };
  saved.turns[0].messages[0].message.content = 'The user-authored instruction.\nOld resolved context.';
  const resolved = await resolvePromptReferenceContext(refs.promptReferenceMarkdown(user), 'current', saved);
  assert.match(resolved.content, /The user-authored instruction/);
  assert.doesNotMatch(resolved.content, /Old resolved context/);
});

test('wrong conversation, replaced, internal and assistant messages are explicit failures', async () => {
  for (const variant of [{ ...user, sessionId: 'other' }, { ...user, messageId: 'assistant' }, { ...user, messageId: 'missing' }, { ...user, turnId: 'missing' }]) {
    await assert.rejects(resolvePromptReferenceContext(refs.promptReferenceMarkdown(variant), 'current', snapshot), /无法引用/);
  }
  const replaced = { ...snapshot, supersededMessageIds: [user.messageId] };
  await assert.rejects(resolvePromptReferenceContext(refs.promptReferenceMarkdown(user), 'current', replaced), /无法引用/);
  const internal = structuredClone(snapshot); internal.turns[0].messages[0].message.visibility = 'internal';
  await assert.rejects(resolvePromptReferenceContext(refs.promptReferenceMarkdown(user), 'current', internal), /无法引用/);
});

test('in-flight references resolve from the host fact without reading another conversation', async () => {
  let reads = 0;
  const reader = async (turnId, messageId) => { reads++; assert.equal(turnId, user.turnId); assert.equal(messageId, user.messageId); return raw; };
  const resolved = await resolvePromptReferenceContext(refs.promptReferenceMarkdown(user), 'current', null, 'zh', reader);
  assert.equal(reads, 1); assert.ok(resolved.content.includes(JSON.stringify(raw.message.content)));
  await assert.rejects(resolvePromptReferenceContext(refs.promptReferenceMarkdown({ ...user, sessionId: 'other' }), 'current', null, 'zh', reader));
  assert.equal(reads, 1);
});

test('browser sources use live navigation and exclude file previews, while selected links stay frozen', () => {
  const tabs = [{ id: 'tab-1', kind: 'resource', detail: { target: 'https://example.test/old', title: 'Old title' } },
    { id: 'file', kind: 'resource', detail: { target: 'C:/file.html' } }, { id: 'review', kind: 'review' }];
  const current = { url: browser.url, title: browser.title, sourceTarget: tabs[0].detail.target, guestWebContentsId: 73, browserRegistration: 'ready' };
  const navigation = { 'tab-1': current };
  const registered = { ...browser, pageId: '73' };
  for (const invalid of [undefined, { ...current, guestWebContentsId: undefined }, { ...current, sourceTarget: browser.url },
    ...[undefined, 'pending', 'failed'].map(browserRegistration => ({ ...current, browserRegistration }))]) {
    assert.deepEqual(inspectorBrowserReferences(tabs, { 'tab-1': invalid }), [], 'no URL-only or stale selection before registration');
  }
  const choices = inspectorBrowserReferences(tabs, navigation);
  assert.deepEqual(choices, [registered]);
  const selected = refs.promptReferenceMarkdown(choices[0]);
  navigation['tab-1'] = { ...current, url: 'https://example.test/next', title: 'Next' };
  assert.equal(inspectorBrowserReferences(tabs, navigation)[0].title, 'Next');
  assert.deepEqual(refs.promptReferenceParts(selected)[0].reference, registered);
});

function guestFixture(register, getId = () => 73) {
  const states = [], calls = [], removed = [];
  const webview = { isConnected: true, getWebContentsId: getId };
  const bridge = register && {
    registerInspectorBrowser(input) { calls.push(input); return register(input); },
    async unregisterInspectorBrowser(input) { removed.push(input); },
  };
  const tracker = trackInspectorGuest(webview, 'tab-1', bridge, state => states.push(state));
  return { tracker, webview, states, calls, removed };
}

test('guest discovery and ACK verification tolerate intermittent getters without replaying registration', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const { tracker, states, calls } = guestFixture(async () => {}, () => {
    if (++reads % 2) throw Error('guest attaching');
    return 73;
  });
  tracker.ready();
  assert.equal(calls.length, 0);
  t.mock.timers.tick(100);
  await Promise.resolve();
  assert.equal(states.at(-1).browserRegistration, 'pending');
  t.mock.timers.tick(400);
  assert.deepEqual(states.at(-1), { guestWebContentsId: 73, browserRegistration: 'ready' });
  assert.deepEqual(calls, [{ tabId: 'tab-1', guestWebContentsId: 73 }]);
  tracker.dispose();
  const personal = guestFixture(undefined);
  personal.tracker.ready();
  assert.deepEqual(personal.states, [{ guestWebContentsId: 73 }], 'normal UI, no browser grant');
  personal.tracker.dispose();
});

test('registration retries are bounded and disposal cancels a pending retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const denied = guestFixture(async () => { throw Error('registration unavailable'); });
  denied.tracker.ready();
  for (const ms of [100, 400, 60000]) {
    await Promise.resolve();
    t.mock.timers.tick(ms);
  }
  assert.equal(denied.calls.length, 3);
  assert.equal(denied.states.at(-1).browserRegistration, 'failed');
  denied.tracker.ready();
  await Promise.resolve();
  denied.tracker.dispose();
  t.mock.timers.tick(60000);
  assert.equal(denied.calls.length, 4);
  assert.deepEqual(denied.removed, [{ tabId: 'tab-1', guestWebContentsId: 73 }]);
});

test('late ACKs cannot revive a closed, timed out or superseded tab', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const scenario of ['closed', 'detached', 'timeout', 'replaced', 'cancelled', 'changed-id']) {
    let id = 73, release;
    const f = guestFixture(({ guestWebContentsId }) => guestWebContentsId === 73
      ? new Promise(resolve => { release = resolve; }) : Promise.resolve(), () => id);
    f.tracker.ready();
    assert.equal(f.states.at(-1).browserRegistration, 'pending');
    if (scenario === 'closed') f.tracker.dispose();
    if (scenario === 'detached') f.webview.isConnected = false;
    if (scenario === 'cancelled') f.tracker.cancel();
    if (scenario === 'changed-id') id++;
    if (scenario === 'timeout') {
      t.mock.timers.tick(6000);
      assert.equal(f.states.at(-1).browserRegistration, 'failed');
    }
    if (scenario === 'replaced') { id++; f.tracker.ready(); await Promise.resolve(); }
    release();
    await Promise.resolve();
    t.mock.timers.tick(60000);
    assert.deepEqual(f.states.filter(state => state.browserRegistration === 'ready').map(state => state.guestWebContentsId),
      scenario === 'replaced' ? [74] : [], scenario);
    assert.equal(f.calls.length, scenario === 'replaced' ? 2 : 1);
    f.tracker.dispose();
    assert.deepEqual(f.removed.map(input => input.guestWebContentsId), scenario === 'replaced' ? [73, 74] : [73]);
  }
});

test('browser references resolve exact CardBush guest identities and never substitute their URL', async () => {
  const selected = { ...browser, pageId: '73' };
  const content = refs.promptReferenceMarkdown(selected);
  assert.deepEqual(refs.parsePromptReference(refs.promptReferenceHref(selected)), selected);
  const calls = [];
  const resolveBrowser = async (sessionId, references) => {
    calls.push({sessionId,references});
    return [{tabId:browser.tabId,id:73,browser:'cardbush',url:browser.url,title:browser.title}];
  };
  const result = await resolvePromptReferenceContext(content+' '+content, 'current', undefined, 'en', undefined, undefined, undefined, resolveBrowser);
  assert.deepEqual(calls,[{sessionId:'current',references:[selected]}]);
  assert.match(result.content,/"browser": "cardbush"/);
  assert.match(result.content,/"pageId": 73/);
  assert.match(result.content,/"controlStatus": "bound"/);
  assert.match(result.content,/Do not open or substitute the same URL in another browser/);
  const missing = refs.promptReferenceMarkdown({kind:'user-turn',sessionId:'current',turnId:'missing',messageId:'missing',title:'Unavailable'});
  await assert.rejects(resolvePromptReferenceContext(content+' '+missing,'current',undefined,'en',undefined,undefined,undefined,resolveBrowser),/Cannot reference/);
  assert.equal(calls.length,1,'an invalid draft does not change the browser target');
  const { rejectRemoteBrowserReferences } = load('src/backend/promptReferenceContext.ts');
  await assert.rejects(resolvePromptReferenceContext(content,'remote',undefined,'en',undefined,undefined,undefined,rejectRemoteBrowserReferences),
    { message: uiText()('promptReferenceContext.this_reference_belongs_to_a_local_cardbush') });
  await assert.rejects(resolvePromptReferenceContext(content,'current',undefined,'en',undefined,undefined,undefined,async()=>{throw Error('selected tab closed');}),/selected tab closed/);
});

test('the picker lists current-conversation user messages only and preserves duplicate titles as distinct identities', () => {
  const message = { id: 'ui-1', messageId: 'user-1', turnId: 'turn-1', conversationId: 'current', role: 'user', content: 'same' };
  const choices = referenceableUserMessages([message, { ...message, id: 'ui-2', messageId: 'user-2' },
    { ...message, role: 'assistant' }, { ...message, conversationId: 'other' }, { ...message, metadata: { __bush_superseded: true } },
    { ...message, metadata: { message_delivery: 'failed' } }, { ...message, metadata: { message_delivery: 'pending' } }], 'current');
  assert.deepEqual(choices.map(item => item.messageId), ['user-1', 'user-2']);
});

test('accepted live user and guidance messages retain Runtime identities before history refresh', () => {
  const { assignTurnToLocalMessages, applyAssistantSegmentBoundary } = load('src/features/chatMessages/transcript/liveMessageUpdates.ts');
  const initial = { current: [{ id: 'optimistic-user', role: 'user', content: 'draft' }] };
  const started = assignTurnToLocalMessages(initial, 'current', 'running-turn', ['optimistic-user'], undefined, 'runtime-user');
  assert.equal(started.current[0].id, 'optimistic-user', 'render identity stays stable');
  assert.equal(started.current[0].messageId, 'runtime-user');
  assert.equal(referenceableUserMessages(started.current, 'current').length, 1);
  const continuation = assignTurnToLocalMessages(started, 'current', 'automatic-next-turn', ['optimistic-user']);
  assert.equal(continuation.current[0].turnId, 'running-turn', 'hidden goal continuation cannot move the referenced user fact');
  const guidance = { current: [{ id: 'guide-user', clientMessageId: 'guide-user', conversationId: 'current', turnId: 'running-turn', role: 'user', content: 'guidance', metadata: { guidance_delivery: 'queued' } }] };
  assert.equal(referenceableUserMessages(guidance.current, 'current').length, 0);
  const applied = applyAssistantSegmentBoundary(guidance, 'current', '', { messageId: '', guidanceMessageId: 'guide-user', turnId: 'running-turn' });
  assert.equal(applied.current[0].messageId, 'guide-user');
  assert.equal(referenceableUserMessages(applied.current, 'current').length, 1);
});
