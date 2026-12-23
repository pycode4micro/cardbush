import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ContextCompactionTransaction } from '../dist/contextCompactionTransaction.js';
import { collectCheckpointSkillExcerpts, checkpointSkillExcerpts, checkpointSkillReceiptEvidence, checkpointSkillSourceLink, validateCheckpointSkillEvidence } from '../dist/checkpointSkillEvidence.js';
import { projectContextCompactionMaintenanceMessages, registerContextCompactionTool } from '../dist/contextCompaction.js';
import { ToolRegistry } from '../dist/toolRegistry.js';
import { InMemoryRuntimeHost, SessionStore } from '../dist/index.js';
import { orderedCheckpointTool } from './helpers/orderedCheckpoint.mjs';

// These are the two recorded Skill snapshots and ten PRE-FIX replies. No live
// provider, configuration, installed Skill or business tool is used by this suite.
const recorded = JSON.parse(readFileSync(new URL('./fixtures/skill-compaction-recorded.json', import.meta.url)));
const fixed = { role: 'system', content: 'Frozen system prefix.' };
const user = content => ({ role: 'user', content });
const block = text => `<skill_constraints>
${text}
</skill_constraints>`;
const normalize = text => text.replace(/\s+/g, ' ').trim();
const rangeFor = (item, quote) => {
  const match = new RegExp(quote.trim().split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')).exec(item.source.content);
  assert.ok(match, quote);
  const offset = match.index;
  const start = item.source.content.slice(0, offset).split('\n').length;
  return { path: item.source.path, start, end: start + match[0].split('\n').length - 1 };
};
const all = item => block(item.rubric.map(rule => `- ${rule.check} ${checkpointSkillSourceLink(rangeFor(item, rule.quote), rule.id)}`).join('\n'));
const result = (id, updates, format = 'incremental') => ({ status: 'completed', text: '', reasoning: '', usage: {}, finishReason: 'tool_calls',
  toolCalls: [{ id, name: 'checkpoint_context', argumentsText: JSON.stringify(format === 'incremental' ? { updates } : { summaries: updates.map(item => item.summary) }) }] });
const receipt = tx => JSON.parse(tx.incremental.history.at(-1).content);
const read = (item, id = `read-${item.name}`, presentation = 'json') => {
  const { path, sha256, content } = item.source;
  return [{ role: 'assistant', content: '', toolCalls: [{ id, name: presentation === 'forwarded' ? 'call_tool' : 'read_file',
    argumentsText: JSON.stringify(presentation === 'forwarded' ? { name: 'read_file', arguments: { path } } : { path }) }] },
  { role: 'tool', toolCallId: id, content: presentation === 'json' ? JSON.stringify({ path, sha256, content })
    : JSON.stringify({ path, sha256 }) + '\n\n[content]\n' + content }];
};
const setup = (histories, format = 'incremental') => {
  let offset = 1;
  const sources = histories.map((messages, source) => {
    const range = { turnId: `turn-${source}`, target: `source ${source}`, startMessage: offset, endMessageExclusive: offset + messages.length };
    offset += messages.length; return range;
  });
  return { messages: [fixed, ...histories.flat()], prefixMessageCount: 1, sources,
    state: { revision: 1, totalTurns: histories.length, unsummarizedTurnIds: sources.map(item => item.turnId) },
    pressure: { ratio: 0.96 }, inputFormat: format, outputTokens: 12000, maximumOutputTokens: 12000 };
};
const entries = tx => checkpointSkillReceiptEvidence(tx.incremental.history.at(-1)).flatMap(row => row.excerpts);
const conserved = (item, excerpts) => {
  for (const rule of item.rubric) {
    const range = rangeFor(item, rule.quote);
    assert.ok(excerpts.some(e => e.start <= range.start && e.end >= range.end), `${rule.id}: source range lost`);
  }
  for (const excerpt of excerpts) {
    assert.equal(excerpt.path, item.source.path);
    assert.equal(excerpt.revision, item.source.sha256);
    assert.equal(excerpt.text, '', 'the checkpoint must not repeat source paragraphs');
  }
};

for (const item of recorded.cases) {
  test(`${item.name}: recorded incomplete handoffs require source links; five offline compactions preserve authored conditions and references`, () => {
    let history = [user(item.request), ...read(item)];
    const registry = new ToolRegistry(); registerContextCompactionTool(registry, () => { throw Error('No execution'); });
    const catalog = JSON.stringify(registry.definitions());
    let expected;
    for (const pass of item.passes) {
      if (pass.stage.user) history.push(user(pass.stage.user));
      const input = setup([history]);
      let tx = new ContextCompactionTransaction(input);
      const job = tx.job(); assert.deepEqual(job.messages[0], fixed); assert.deepEqual(tx.job(), job);
      assert.doesNotMatch(job.messages.at(-1).content, /Every ID must|"keep":"all"/);
      assert.equal(tx.accept(result(`bad-${pass.pass}`, [{ source: 0, summary: pass.summary }])), false);
      assert.deepEqual(tx.canonicalMessages.slice(0, input.messages.length), input.messages);
      // This authored fixture tests transport/validation, not model understanding.
      const handoff = `${pass.stage.note}\n${all(item)}`;
      assert.equal(tx.accept(result(`fixed-${pass.pass}`, [{ source: 0, summary: handoff }])), true, JSON.stringify(receipt(tx)));
      const saved = JSON.parse(JSON.stringify(tx.incremental.history));
      tx = new ContextCompactionTransaction({ ...input, continuation: saved });
      conserved(item, entries(tx));
      expected ??= entries(tx); assert.deepEqual(entries(tx), expected);
      for (const rule of item.rubric) assert.ok(receipt(tx).summaries[0].summary.includes(rule.check));
      assert.ok(!JSON.stringify(receipt(tx).skill_evidence).includes(item.source.content));
      history = JSON.parse(JSON.stringify(tx.incremental.history.slice(-2)));
      assert.equal(JSON.stringify(registry.definitions()), catalog);
    }
  });
}

test('file versions, line coverage and source membership are checked without claiming semantic validation', () => {
  const item = recorded.cases[0], other = structuredClone(item);
  other.source.sha256 = 'new-revision';
  const excerpts = collectCheckpointSkillExcerpts([...read(item), ...read(other, 'changed')]);
  const contract = { excerpts, messages: [], evidenceMessages: new Set() };
  const check = link => validateCheckpointSkillEvidence(block(`- Before editing, reread the applicable constraints. ${link}`), contract);
  assert.match(check(checkpointSkillSourceLink(rangeFor(item, item.rubric[0].quote))).issue, /Ambiguous/);
  const ref = { ...rangeFor(item, item.rubric[0].quote), revision: item.source.sha256 };
  assert.equal(check(checkpointSkillSourceLink(ref)).issue, undefined);
  assert.match(check(checkpointSkillSourceLink({ ...ref, revision: 'invented' })).issue, /Unknown/);
  assert.match(check(checkpointSkillSourceLink({ ...ref, start: 99999, end: 99999 })).issue, /not delivered/);
  assert.match(check(checkpointSkillSourceLink({ ...ref, path: 'C:/other/SKILL.md' })).issue, /Unknown/);
  assert.match(validateCheckpointSkillEvidence(block('- Missing source.'), contract).issue, /source line link/);
  assert.match(validateCheckpointSkillEvidence(block('{"keep":"all","retire":[]}'), contract).issue, /Markdown/);
  assert.deepEqual(validateCheckpointSkillEvidence(block('none: User ended the workflow; no future execution remains.'), contract), { excerpts: [] });
});

test('mixed guidance: keep the uncited lead as prose, freeze the actual call, validate every remaining Skill link and restore the recorded repair', () => {
  const item = recorded.cases[0];
  const guidance = { ...user('An independent correction.'), name: 'turn_guidance' };
  const input = { ...setup([[user(item.request), ...read(item), guidance], [user('Later request.')]]), isolateSources: true };
  const original = structuredClone(input.messages);
  const note = '- An unverified observation about `the task`.';
  const rule = '- A requirement. ' + checkpointSkillSourceLink(rangeFor(item, item.rubric[0].quote));
  const proposed = 'Original facts.\n' + block(note + '\n' + rule);
  const first = result('first', [{ source: 0, summary: proposed }]);
  const tx = new ContextCompactionTransaction(input);
  tx.job();
  assert.equal(tx.accept(first), false);
  const partial = receipt(tx);
  assert.deepEqual(partial.accepted, [0]);
  assert.equal(partial.source_repairs[0].reason, 'uncited_note_outside_skill');
  const resolved = partial.source_repairs[0].summary;
  assert.equal(resolved.split(note).length, 2);
  assert.ok(resolved.indexOf(note) < resolved.indexOf('<skill_constraints>'));
  assert.ok(resolved.endsWith(block(rule)));
  assert.equal(entries(tx).length, 1);
  assert.equal(tx.incremental.history.at(-2).toolCalls[0].argumentsText, first.toolCalls[0].argumentsText);
  const restored = new ContextCompactionTransaction({ ...input, continuation: structuredClone(tx.incremental.history) });
  restored.job();
  assert.equal(restored.accept(result('next', [{ source: 1, summary: 'Later.' }])), true);
  assert.equal(receipt(restored).summaries[0].summary, resolved);
  assert.deepEqual(input.messages, original);
});

test('ten sources: a guided active Turn completes once after history batches and retains both corrections in its own evidence', () => {
  const item = recorded.cases[0];
  const corrections = ['Keep the working draft.', 'Deliver the revised copy only.'];
  const active = [user('Review the draft.'), ...read(item), ...corrections.map(content => ({ ...user(content), name: 'turn_guidance' }))];
  const input = setup([...Array.from({ length: 9 }, (_, i) => [user('Earlier request ' + i)]), active]);
  input.state.activeTurn = { turnId: input.state.unsummarizedTurnIds.pop(), throughMessageId: 'last-guidance' };
  const options = { ...input, currentInputMessages: [active[0]], isolateSources: true, historyBatchLimit: 3 };
  const tx = new ContextCompactionTransaction(options);
  const submitted = new Set();
  const rule = '- Cited rule. ' + checkpointSkillSourceLink(rangeFor(item, item.rubric[0].quote));
  while (!tx.incremental.complete) {
    const job = tx.job();
    const updates = job.sourceRanges.map(range => {
      const source = input.sources.findIndex(entry => entry.turnId === range.turnId);
      assert.ok(source >= 0 && !submitted.has(source));
      submitted.add(source);
      return { source, summary: source === 9 ? block('- Other facts.\n' + rule) : 'History ' + source };
    });
    assert.ok(updates.length);
    tx.accept(result('batch-' + submitted.size, updates));
    assert.deepEqual(receipt(tx).rejected, []);
  }
  const saved = receipt(tx);
  assert.equal(submitted.size, 10);
  assert.deepEqual(saved.source_repairs.map(row => row.source), [9]);
  assert.equal(saved.summaries[9].current, true);
  assert.deepEqual(saved.source_evidence.filter(entry => corrections.includes(entry.user_excerpt)),
    corrections.map(user_excerpt => ({ turn_id: 'turn-9', user_excerpt })));
  const restored = new ContextCompactionTransaction({ ...options, continuation: structuredClone(tx.incremental.history) });
  assert.deepEqual(restored.incremental.value, tx.incremental.value);
});

test('lead-note handling cannot grant Skill evidence, borrow another source, hide broken citations or repair ambiguous markup', () => {
  const item = recorded.cases[0];
  const guidance = { ...user('Correction.'), name: 'turn_guidance' };
  const rule = '- Rule ' + checkpointSkillSourceLink(rangeFor(item, item.rubric[0].quote));
  const mixed = block('- Note\n' + rule);
  for (const [messages, summary] of [
    [[], mixed], [[{ ...guidance, visibility: 'internal' }], mixed],
    [[guidance], block('- Note')], [[guidance], block('- Note\n- Uncited\n' + rule)],
    [[guidance], block('- Note\n- Bad [claim](file:///wrong#L1)')],
    [[guidance], block('- Note\n' + rule.replace(/#L\d+(?:-L\d+)?/, '#L999999'))],
    [[guidance], block('- [broken](#L0\n' + rule)],
    [[guidance], block('- Parent\n  - Nested\n' + rule)],
    [[guidance], block('- Note\n' + rule + '\n- Unlinked tail')],
    [[guidance], mixed + mixed],
  ]) {
    const tx = new ContextCompactionTransaction(setup([[user(item.request), ...read(item), ...messages], [guidance]]));
    tx.job();
    tx.accept(result('bad', [{ source: 0, summary }]));
    assert.deepEqual(receipt(tx).accepted, [], summary);
    assert.equal(receipt(tx).source_repairs, undefined);
    assert.equal(entries(tx).length, 0);
  }
});

test('isolated repair identifies uncited paragraphs and keeps accepted Skill references separate from ordinary facts', () => {
  const item = recorded.cases[0];
  const input = { ...setup([[user('Earlier exchange.')], [user(item.request), ...read(item)], [user('Next exchange.')]]), isolateSources: true };
  const tx = new ContextCompactionTransaction(input);
  tx.accept(result('first', [{ source: 0, summary: 'Earlier work.' }]));
  const link = checkpointSkillSourceLink(rangeFor(item, item.rubric[0].quote));
  const skill = `- Apply the scoped requirement. ${link}`;
  const notes = 'The tool used a dated snapshot.';
  const bad = result('mixed', [{ source: 1, summary: block(skill + '\n- ' + notes) }]);
  assert.equal(tx.accept(bad), false);
  const retry = tx.job();
  assert.match(retry.messages.at(-1).content, /"updates":\[\{"source":1/);
  assert.match(retry.messages.at(-1).content, /paragraph\(s\) 2 lack a source line link/);
  assert.match(retry.messages.at(-1).content, /outside <\/skill_constraints>/);
  const restored = new ContextCompactionTransaction({ ...input, continuation: structuredClone(tx.incremental.history) });
  assert.deepEqual(restored.job().messages, retry.messages);
  const fixedSummary = notes + '\n' + block(skill);
  assert.equal(restored.accept(result('corrected', [{ source: 1, summary: fixedSummary }])), false);
  const next = restored.job().messages;
  assert.ok(next.some(m => m.toolCallId === 'corrected'));
  assert.ok(!next.some(m => m.toolCallId === 'mixed'));
  assert.equal(restored.accept(result('last', [{ source: 2, summary: 'Next work.' }])), true);
  assert.equal(receipt(restored).summaries[1].summary, fixedSummary);
  assert.ok(restored.incremental.history.some(m => m.toolCallId === 'mixed'));
});

test('native/forwarded reads, partial text archives and reference reads in reverse order track only delivered lines', () => {
  const item = recorded.cases[1];
  assert.deepEqual(collectCheckpointSkillExcerpts(read(item, 'read', 'text')), collectCheckpointSkillExcerpts(read(item, 'read')));
  assert.deepEqual(collectCheckpointSkillExcerpts(read(item, 'read', 'forwarded')), collectCheckpointSkillExcerpts(read(item, 'read')));
  const pair = read(item, 'archive', 'text');
  const prefix = pair[1].content.slice(0, pair[1].content.indexOf('\n\n[content]\n') + 12) + 'first complete line\npartial condition';
  pair[1].content = JSON.stringify({ archived: true, format: 'text', locator: 'tool-result://s/t/archive', originalChars: 20000 }) + '\n\n' + prefix;
  const actual = collectCheckpointSkillExcerpts(pair);
  assert.equal(actual[0].text, 'first complete line\n'); assert.equal(actual[0].end, 1);
  assert.equal(actual[1].start, 2); assert.equal(actual[1].unresolved, 'tool-result://s/t/archive');
  const reference = { name: 'reference', source: { path: item.source.path.replace('SKILL.md', 'resources.md'), content: 'Use the shared queue.', sha256: 'ref-version' } };
  assert.equal(collectCheckpointSkillExcerpts(read(reference)).length, 0);
  assert.ok(collectCheckpointSkillExcerpts([...read(reference), ...read(item)]).some(e => e.path === reference.source.path));
  const tx = new ContextCompactionTransaction(setup([[...read(item), ...read(reference)]]));
  const summary = block(`- Before a heavy task, reread the resource policy. ${checkpointSkillSourceLink({ path: reference.source.path, start: 1, end: 1 })}`);
  assert.equal(tx.accept(result('reference-only', [{ source: 0, summary }])), true);
  const revised = structuredClone(reference); revised.source.sha256 = 'ref-version-2';
  const retained = collectCheckpointSkillExcerpts([...tx.incremental.history.slice(-2), ...read(revised, 'reread-reference')]);
  assert.deepEqual(new Set(retained.map(e => e.revision)), new Set(['ref-version', 'ref-version-2']), 'a known support file remains tracked after its parent text is compacted');
  const ranged = read(item); ranged[1].content = JSON.stringify({ path: item.source.path, sha256: item.source.sha256, start_line: 180, content: 'one\ntwo\n' });
  assert.deepEqual(collectCheckpointSkillExcerpts(ranged).map(e => [e.start, e.end]), [[180, 181]]);
});

const root = { name: 'root', source: { path: 'C:/plugin/skills/operator/SKILL.md', sha256: 'a'.repeat(64), content: 'Check scope before reporting.' } };
const guide = { name: 'guide', source: { path: 'C:/plugin/docs/routing.md', sha256: 'b'.repeat(64), content: 'Heading\r\nInternal draft.\r\nReview queue.\r\n' } };
const guideRange = { path: guide.source.path, revision: guide.source.sha256, start: 2, end: 3 };
const rootRule = '- Check scope. ' + checkpointSkillSourceLink({ path: root.source.path, revision: root.source.sha256, start: 1, end: 1 });
const withGuide = (range = guideRange) => block(rootRule + '\n- Check routing. ' + checkpointSkillSourceLink(range));

test('an independent native read can substantiate a handoff without expanding the prompt or frozen history', () => {
  const extra = { name: 'extra', source: { ...guide.source, path: 'C:/other/notes.md', content: 'Unrelated file.' } };
  const docs = [...read(guide, 'doc', 'text'), ...read(extra)];
  const input = { ...setup([[user('Draft a report.'), ...docs, ...read(root)]]), isolateSources: true };
  const original = structuredClone(input.messages);
  let tx = new ContextCompactionTransaction(input);
  const request = tx.job().messages;
  assert.deepEqual(request.slice(0, original.length), original);
  assert.deepEqual(collectCheckpointSkillExcerpts(input.messages).map(e => e.path), [root.source.path]);
  assert.doesNotMatch(request.at(-1).content, /routing\.md|notes\.md/);
  assert.equal(tx.accept(result('long', [{ source: 0, summary: 'x'.repeat(6001) }])), false);
  assert.match(receipt(tx).rejected[0].reason, /Skill handoff is missing|skill_constraints/);
  assert.equal(tx.accept(result('missing', [{ source: 0, summary: block(rootRule + '\n- Uncited route.') }])), false);
  assert.match(receipt(tx).rejected[0].reason, /paragraph\(s\) 2/);
  const retry = tx.job().messages;
  tx = new ContextCompactionTransaction({ ...input, continuation: structuredClone(tx.incremental.history) });
  assert.deepEqual(tx.job().messages, retry);
  const verified = 'x'.repeat(6001) + '\n' + withGuide();
  assert.equal(tx.accept(result('verified', [{ source: 0, summary: verified }])), true);
  assert.equal(tx.incremental.value.summaries[0], verified);
  assert.deepEqual(entries(tx).map(e => [e.read, e.start, e.end, e.text]), [['read-root', 1, 1, ''], ['doc', 2, 3, '']]);
  assert.doesNotMatch(JSON.stringify(receipt(tx).skill_evidence), /Internal draft|notes\.md/);
  assert.deepEqual(tx.canonicalMessages.slice(0, original.length), original);
  assert.deepEqual(input.messages, original);
  const next = new ContextCompactionTransaction(setup([tx.incremental.history.slice(-2)]));
  assert.equal(next.accept(result('broader', [{ source: 0, summary: withGuide({ ...guideRange, start: 1 }) }])), false);
  assert.match(receipt(next).rejected[0].reason, /not delivered/);
  assert.equal(next.accept(result('again', [{ source: 0, summary: withGuide() }])), true);
  assert.deepEqual(entries(next), entries(tx));
  const ordinary = new ContextCompactionTransaction(setup([docs]));
  assert.equal(ordinary.accept(result('ordinary', [{ source: 0, summary: 'No Skill was invoked.' }])), true);
  assert.equal(receipt(ordinary).skill_evidence, undefined);
});

test('an isolated checkpoint distinguishes invalid source numbers from misplaced Skill fields', () => {
  const input = { ...setup([[...read(root), ...read(guide)]]), isolateSources: true };
  const tx = new ContextCompactionTransaction(input);
  assert.equal(tx.accept(result('string', [{ source: '0', summary: withGuide() }])), false);
  assert.match(tx.job().messages.at(-1).content, /integer source number/);
  assert.equal(tx.accept(result('extra', [{ source: 0, summary: 'Drafted.', skill_constraints: withGuide() }])), false);
  assert.match(tx.job().messages.at(-1).content, /Remove extra fields.*inside the summary string/);
  assert.equal(tx.accept(result('nested', [{ source: 0, summary: 'Drafted.\n' + withGuide() }])), true);
  assert.deepEqual(entries(tx).map(e => e.read), ['read-root', 'read-guide']);
});

test('repair names the exact broken Markdown link without reflecting its URL or relaxing range checks', () => {
  const input = { ...setup([[...read(root), ...read(guide)]]), isolateSources: true };
  const tx = new ContextCompactionTransaction(input);
  const notice = tx.job().messages.at(-1).content;
  assert.match(notice, /one contiguous range per link/);
  assert.match(notice, /read receipt/);
  const broken = withGuide().replace('</skill_constraints>', ' [other](<C:/private/never-repeat.md#L2-L3,L5>)\n</skill_constraints>');
  assert.equal(tx.accept(result('broken', [{ source: 0, summary: broken }])), false);
  const repair = tx.job().messages.at(-1).content;
  assert.match(repair, /paragraph 2, link 2: .*separate links/);
  assert.doesNotMatch(repair, /never-repeat/);
  assert.equal(tx.accept(result('overflow', [{ source: 0, summary: withGuide({ ...guideRange, end: 5 }) }])), false);
  assert.match(receipt(tx).rejected[0].reason, /paragraph 2, link 1: .*First missing line: 4/);
  assert.equal(tx.accept(result('repaired', [{ source: 0, summary: withGuide() }])), true);
  assert.deepEqual(tx.canonicalMessages.slice(0, input.messages.length), input.messages);
});

test('supplementary reads cannot replace the Skill, borrow another source, or combine revisions and gaps', () => {
  const segment = (id, start_line, sha256 = guide.source.sha256) => {
    const pair = read(guide, id);
    pair[1].content = JSON.stringify({ ...guide.source, content: 'One delivered line.\n', start_line, sha256 });
    return pair;
  };
  const tx = new ContextCompactionTransaction(setup([[...read(root), ...segment('two', 2), ...segment('four', 4),
    ...segment('changed', 3, 'c'.repeat(64))], read(guide, 'other-turn')]));
  for (const [id, summary, expected] of [
    ['gap', withGuide({ ...guideRange, end: 4 }), /not delivered/],
    ['ambiguous', withGuide({ ...guideRange, revision: undefined }), /Ambiguous/],
    ['wrong-version', withGuide({ ...guideRange, revision: 'd'.repeat(64) }), /Unknown/],
    ['other-path', withGuide({ ...guideRange, path: 'D:/plugin/docs/routing.md' }), /Unknown/],
    ['unanchored', block('- See ' + checkpointSkillSourceLink({ ...guideRange, end: 2 })), /Skill index/],
  ]) {
    assert.equal(tx.accept(result(id, [{ source: 0, summary }])), false);
    assert.match(receipt(tx).rejected[0].reason, expected);
  }
  assert.equal(tx.accept(result('exact', [{ source: 0, summary: withGuide({ ...guideRange, end: 2 }) },
    { source: 1, summary: 'Other turn.' }])), true);
  assert.deepEqual(entries(tx).map(e => e.read), ['read-root', 'two']);
});

test('an unread revision requires disambiguation without granting coverage or blocking the earlier read', () => {
  const changed = read(guide, 'unread');
  const revision = 'c'.repeat(64);
  changed[1].content = JSON.stringify({ path: guide.source.path, sha256: revision, start_line: 2, unread: true,
    source_locator: 'tool-result://s/t/unread' });
  const tx = new ContextCompactionTransaction(setup([[...read(root), ...read(guide), ...changed]]));
  const submit = (id, range) => tx.accept(result(id, [{ source: 0, summary: withGuide(range) }]));
  assert.equal(submit('no-version', { ...guideRange, revision: undefined }), false);
  assert.match(receipt(tx).rejected[0].reason, /Ambiguous/);
  assert.equal(submit('unread-version', { ...guideRange, revision, end: 2 }), false);
  assert.match(receipt(tx).rejected[0].reason, /not delivered/);
  assert.equal(submit('observed-version', guideRange), true);
  assert.deepEqual(entries(tx).map(e => e.read), ['read-root', 'read-guide']);
});

test('ordered and forwarded reads trust only delivered lines, never a cut tail or an unread placeholder', () => {
  const pair = read(guide, 'forwarded', 'forwarded');
  pair[1].content = JSON.stringify({ archived: true, format: 'text', locator: 'tool-result://s/t/doc' }) + '\n\n' +
    pair[1].content.slice(0, -5);
  const tx = new ContextCompactionTransaction(setup([[...read(root), ...pair]], 'ordered'));
  assert.throws(() => tx.accept(result('tail', [{ summary: withGuide() }], 'ordered')), /not delivered/);
  assert.equal(tx.accept(result('complete', [{ summary: withGuide({ ...guideRange, end: 2 }) }], 'ordered')), true);
  const archived = read(root, 'archive');
  archived[1].content = JSON.stringify({ archived: true, locator: 'tool-result://s/t/skill', preview:
    JSON.stringify({ path: root.source.path, sha256: root.source.sha256, unread: true }) });
  const unread = new ContextCompactionTransaction(setup([archived]));
  assert.equal(unread.accept(result('guess', [{ source: 0, summary: block(rootRule) }])), false);
  assert.match(receipt(unread).rejected[0].reason, /not delivered/);
});

test('file-shaped tool output, arguments, failed reads and replacements are not supporting evidence', () => {
  for (const [name, fields] of [
    ['plugin_read_file', {}], ['read_file', { ok: false }], ['read_file', { source_replaced: true }], ['read_file', { runtimeError: {} }],
    ['read_file', { unread: true }], ['read_file', { path: undefined }], ['read_file', { sha256: undefined }],
  ]) {
    const pair = read(guide);
    pair[0].toolCalls[0].name = name;
    pair[1].content = JSON.stringify({ ...guide.source, ...fields });
    const tx = new ContextCompactionTransaction(setup([[...read(root), ...pair]]));
    assert.equal(tx.accept(result('fake', [{ source: 0, summary: withGuide() }])), false);
    assert.match(receipt(tx).rejected[0].reason, /Unknown/);
  }
});

test('saved compact references reject tampered ranges, versions and text', () => {
  const item = recorded.cases[0], tx = new ContextCompactionTransaction(setup([[user(item.request), ...read(item)]]));
  assert.equal(tx.accept(result('good', [{ source: 0, summary: all(item) }])), true);
  for (const field of ['start', 'revision', 'text']) {
    const pair = structuredClone(tx.incremental.history.slice(-2)); const data = JSON.parse(pair[1].content);
    if (field === 'revision') data.skill_evidence[0].origins[0].revision = 'forged';
    else data.skill_evidence[0].excerpts[0][field] = field === 'text' ? 'forged source' : 99999;
    pair[1].content = JSON.stringify(data);
    assert.throws(() => collectCheckpointSkillExcerpts(pair), /Invalid saved checkpoint Skill evidence/);
  }
});

test('emergency projection retains complete Skill excerpts and still archives ordinary large results', () => {
  const item = recorded.cases[1], skill = read(item);
  const log = [{ role: 'assistant', content: '', toolCalls: [{ id: 'logs', name: 'read_file', argumentsText: '{"path":"C:/logs/build.log"}' }] },
    { role: 'tool', toolCallId: 'logs', content: 'Routine log. '.repeat(10000) }];
  const projected = projectContextCompactionMaintenanceMessages({ messages: [...skill, ...log], sessionId: 's', turnId: 't',
    pressure: { estimatedPromptTokens: 40000, usableInputTokens: 4000, ratio: 10, measurement: 'provider', reservedOutputTokens: 1000,
      fallbackPromptTokens: 40000, fallbackScale: 1 } });
  assert.equal(projected.compactedToolResults, 1);
  assert.deepEqual(projected.messages.slice(0, 2), skill);
  assert.ok(projected.removedChars > 0);
});

test('committed ordered receipts retain exact Skill sources across five compactions', () => {
  const item = recorded.cases[1];
  let history = [user(item.request), ...read(item)];
  let original;
  for (let round = 0; round < 5; round++) {
    const tx = new ContextCompactionTransaction(setup([history], 'ordered'));
    const candidate = result(`ordered-${round}`, [{ source: 0, summary: all(item) }], 'ordered');
    assert.equal(tx.accept(candidate), true);
    history = [{ role: 'assistant', content: '', toolCalls: candidate.toolCalls },
      { role: 'tool', toolCallId: candidate.toolCalls[0].id,
        content: JSON.stringify({ ...tx.receiptEvidence, summarized_turns: ['turn-0'] }) }];
    original ??= collectCheckpointSkillExcerpts(history);
    assert.deepEqual(collectCheckpointSkillExcerpts(history), original);
    conserved(item, original);
  }
});

for (const ordered of [false, true]) test(`retained Skill evidence is included in the final input budget (ordered=${ordered})`, async t => {
  const item = recorded.cases[1], store = new SessionStore(), now = '2026-10-18T07:40:00Z';
  store.commitTurn('s', { turnId: 'original', turnSequence: 1, createdAt: now, completedAt: now,
    status: 'completed', reason: 'model_response_completed', usage: {},
    messages: [user(item.request), ...read(item)].map((message, index) => ({ messageId: `m-${index}`, turnId: 'original',
      turnSequence: 1, messageIndex: index, createdAt: now, message })) });
  const before = structuredClone(store.snapshot('s').turns);
  let attempts = 0, candidateCounts = 0;
  const host = new InMemoryRuntimeHost({ sessionStore: store, registerDefaultWorkspaceTools: false, provider: {
    async countInputTokens(request) {
      const maintenance = request.messages.some(m => m.name === 'context_pressure');
      const evidence = request.messages.filter(m => m.role === 'tool').flatMap(checkpointSkillReceiptEvidence);
      if (!maintenance && evidence.length) { candidateCounts++; conserved(item, evidence.flatMap(row => row.excerpts)); }
      return { source: 'provider', inputTokens: maintenance ? 1000 : evidence.length ? 3500 : 2950 };
    },
    async *stream(request) {
      assert.ok(request.messages.some(m => m.name === 'context_pressure'), 'oversized final context is never dispatched');
      const call = result(`budget-${++attempts}`, [{ source: 0, summary: all(item) }], ordered ? 'ordered' : 'incremental').toolCalls[0];
      yield { protocol: 'bush.model_event.v1', requestId: request.requestId, sequence: 0, kind: 'tool_call_delta', createdAt: now,
        index: 0, toolCallId: call.id, nameDelta: call.name, argumentsDelta: call.argumentsText };
      yield { protocol: 'bush.model_event.v1', requestId: request.requestId, sequence: 1, kind: 'response_completed', createdAt: now, finishReason: 'tool_calls' };
    },
  } });
  t.after(() => host.sendCommand({ kind: 'runtime.shutdown', payload: {} }));
  const terminal = await host.runSessionTurn({ protocol: 'bush.session_turn_request.v1', requestId: 'current', sessionId: 's', turnId: 'current',
    model: 'offline-fixture', prefixMessages: [fixed], inputMessages: [{ messageId: 'next', message: user('Continue.') }],
    ...(ordered ? { tools: [orderedCheckpointTool] } : {}), maxOutputTokens: 1000, metadata: { contextWindowTokens: 4000 } });
  assert.equal(terminal.payload.reason, 'context_compaction_result_limit_exceeded', JSON.stringify(terminal.payload));
  assert.equal(attempts, 3);
  assert.equal(candidateCounts, 3);
  assert.deepEqual(store.snapshot('s').turns.slice(0, 1), before);
  assert.equal(store.snapshot('s').turns.at(-1).contextCheckpoint, undefined);
});
