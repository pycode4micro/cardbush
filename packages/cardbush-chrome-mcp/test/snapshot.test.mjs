import assert from 'node:assert/strict';
import test from 'node:test';
import { PageSnapshots, snapshotSchema } from '../dist/pageSnapshot.js';
import { createCardbushBrowserServer } from '../dist/index.js';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

function node(id, role, name = '', children = [], more = {}) {
  return { nodeId: String(id), backendDOMNodeId: id, ignored: false, role: { value: role }, name: { value: name }, childIds: children.map(String), ...more };
}
function fixture(nodes) {
  let loader = 'first', reads = 0;
  const snapshots = new PageSnapshots();
  const command = async name => {
    if (name === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', loaderId: loader, url: 'https://fixture.test/' } } };
    if (name === 'Accessibility.enable') return {};
    assert.equal(name, 'Accessibility.getFullAXTree'); reads++; return { nodes };
  };
  return { snapshots, command, read: (input = {}, scope = 'a', pageId = 1) => snapshots.read(command, scope, pageId, input),
    navigate: () => { loader = 'next'; }, reads: () => reads };
}
const lines = result => result.text.split('\n').filter(line => line.startsWith('uid='));

test('prose reads can collect split evidence past navigation and layout rows in one bounded snapshot', async () => {
  const f = fixture([
    ...Array.from({ length: 65 }, (_, i) => node(i + 1, 'link', 'Navigation ' + i)),
    node(66, 'paragraph', '', [67, 68, 69]), node(67, 'StaticText', 'Reserved for documentation'),
    node(68, 'StaticText', 'example.com'), node(69, 'StaticText', 'example.org'),
    node(70, 'StaticText', 'Unavailable for registration or transfer'),
  ]);
  const page = await f.read(snapshotSchema.parse({ roles: ['StaticText'] }));
  assert.equal(f.reads(), 1);
  assert.equal(page.structured.hasMore, false);
  assert.equal(page.structured.returned, 4);
  assert.doesNotMatch(page.text, /Navigation/);
  for (const evidence of ['documentation', 'example.com', 'example.org', 'registration or transfer']) {
    assert.ok(page.text.includes(evidence));
  }
  const withLinks = await f.read({ roles: ['StaticText', 'link'] });
  assert.match(withLinks.text, /Navigation/);
  assert.equal(withLinks.structured.hasMore, true, 'link discovery keeps the normal page budget');
  f.snapshots.clear('a');
});

test('prose stays in AX reading order across inline code, cursors and scoped full text', async () => {
  const f = fixture([
    node(1, 'RootWebArea', '', [2, 3]), node(2, 'paragraph', '', [4, 5, 6, 7, 8]), node(3, 'StaticText', 'Next paragraph'),
    node(4, 'StaticText', 'Examples:'), node(5, 'code', '', [9]), node(6, 'StaticText', 'and'),
    node(7, 'link', '', [10]), node(8, 'StaticText', 'cannot be registered or transferred'),
    node(9, 'StaticText', 'example.com'), node(10, 'StaticText', 'example.org'),
    node(11, 'StaticText', 'Detached', [11, 999]),
  ]);
  const ids = page => lines(page).map(line => Number(/^uid=cb_(\d+)/.exec(line)[1]));
  const first = await f.read({ roles: ['StaticText'], limit: 5 });
  assert.deepEqual(ids(first), [4, 9, 6, 10, 8]);
  assert.equal(first.structured.returned, 5);
  const tail = await f.read({ cursor: first.structured.nextCursor });
  assert.deepEqual(ids(tail), [3, 11]);
  assert.equal(f.reads(), 1);
  const subtree = await f.read({ rootUid: 'cb_2', roles: ['statictext'], fullText: true });
  assert.deepEqual(ids(subtree), ids(first));
  assert.equal(subtree.structured.hasMore, false);
  assert.deepEqual(ids(await f.read({ rootUid: 'cb_2' })), [2, 4, 5, 6, 7, 8, 9, 10], 'ordinary element lookup retains its order');
  f.snapshots.clear('a');
});

test('link discovery, mixed roles and interactive paging keep the original first target', async () => {
  const f = fixture([
    node(1, 'RootWebArea', '', [2, 3]), node(2, 'paragraph', '', [4, 5, 6]),
    node(3, 'link', 'footer', [7]), node(4, 'StaticText', 'first'), node(5, 'link', 'inline', [8]),
    node(6, 'StaticText', 'last'), node(7, 'StaticText', 'footer text'), node(8, 'StaticText', 'inline text'),
  ]);
  const ids = page => lines(page).map(line => Number(/^uid=cb_(\d+)/.exec(line)[1]));
  const roles = ['link', 'StaticText'];
  assert.deepEqual(ids(await f.read({ roles })), [3, 4, 5, 6, 7, 8]);
  assert.deepEqual(ids(await f.read({ roles: ['link'] })), [3, 5]);
  assert.deepEqual(ids(await f.read({ roles: ['StaticText'] })), [4, 8, 6, 7]);
  assert.deepEqual(ids(await f.read({ rootUid: 'cb_1', fullText: true })), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(ids(await f.read({ rootUid: 'cb_1', fullText: true, roles })), [3, 4, 5, 6, 7, 8]);
  assert.deepEqual(ids(await f.read({ roles: ['StaticText'], inspectLimit: 1 })), [4, 6, 7, 8]);
  for (const input of [{}, { rootUid: 'cb_1', fullText: true }]) {
    const first = await f.read({ ...input, roles, interactiveOnly: true, limit: 1 });
    assert.deepEqual(ids(first), [3]);
    assert.deepEqual(ids(await f.read({ cursor: first.structured.nextCursor })), [5]);
  }
  f.snapshots.clear('a');
});

test('pagination is bounded, explicit reads repeat, and continuation does not fetch the whole tree again', async () => {
  const f = fixture(Array.from({ length: 250 }, (_, i) => node(i + 1, 'button', `Item ${i} ${'中'.repeat(80)}`)));
  const all = [];
  let page = await f.read();
  assert.equal(page.structured.matchedNodes, 250);
  while (true) {
    assert.ok(JSON.stringify(page).length < 10_000);
    all.push(...lines(page));
    if (!page.structured.hasMore) break;
    const input = { cursor: page.structured.nextCursor };
    page = await f.read(input);
    assert.deepEqual(await f.read(input), page);
  }
  assert.equal(all.length, 250);
  assert.equal(new Set(all).size, 250);
  assert.equal(f.reads(), 1);
  f.snapshots.clear('a');
});

test('scope, role and full-field search filters work without ignored/generic/InlineTextBox duplicates', async () => {
  const nodes = [node(1, 'RootWebArea', '', [2, 9]), node(2, 'generic', '', [3, 4, 5]), node(3, 'button', 'Needle'),
    node(4, 'StaticText', 'Needle', [6]), node(6, 'InlineTextBox', 'Needle'), node(5, 'button', 'Hidden', [], { ignored: true }),
    node(9, 'button', 'Outside')];
  const f = fixture(nodes);
  assert.equal((await f.read({ rootUid: 'cb_2' })).structured.matchedNodes, 2);
  assert.equal((await f.read({ rootUid: 'cb_2', roles: ['BUTTON'], query: 'needle' })).structured.returned, 1);
  assert.equal((await f.read({ rootUid: 'cb_2', query: 'Outside' })).structured.emptyReason, 'no_matches');
  await assert.rejects(f.read({ rootUid: 'cb_500' }), { code: 'snapshot_root_missing' });
  f.snapshots.clear('a');
});

test('long fields are marked previews and can be read completely in focused, paginated chunks', async () => {
  const long = ' \n' + '😀中\u0001"\\'.repeat(1300) + 'END-NEEDLE\t\n ';
  const f = fixture([node(1, 'textbox', long, [], { value: { value: 'v'.repeat(7000) }, description: { value: 'Desc'.repeat(1500) } })]);
  const preview = await f.read({ query: 'END-NEEDLE' });
  assert.equal(preview.structured.returned, 1, 'query searches beyond the preview');
  assert.equal(preview.structured.previewNodes, 1);
  assert.match(preview.text, /preview;/);
  assert.ok(JSON.stringify(preview).length < 10_000);
  const recovered = { name: '', value: '', description: '' };
  let page = await f.read({ rootUid: 'cb_1', fullText: true, limit: 4 });
  while (true) {
    assert.ok(JSON.stringify(page).length < 10_000);
    for (const line of lines(page)) {
      const match = / field=(\w+) offset=(\d+) totalChars=(\d+) text=(.*)$/.exec(line);
      assert.ok(match, line);
      assert.equal(Number(match[2]), recovered[match[1]].length);
      recovered[match[1]] += JSON.parse(match[4]);
    }
    if (!page.structured.hasMore) break;
    assert.ok(page.structured.returned > 0, 'a cursor must always advance');
    page = await f.read({ cursor: page.structured.nextCursor, limit: 4 });
  }
  assert.deepEqual(recovered, { name: long, value: 'v'.repeat(7000), description: 'Desc'.repeat(1500) });
  f.snapshots.clear('a');
});

test('a README-sized static text fills bounded pages without repeat reads or missing text', async () => {
  const source = 'Readme introduction and examples. '.repeat(2000).slice(0, 65_000);
  const f = fixture([node(1, 'StaticText', source)]);
  let result = await f.read({ rootUid: 'cb_1', fullText: true });
  let recovered = '', calls = 0;
  for (;;) {
    calls++;
    assert.ok(JSON.stringify(result).length < 10_000);
    for (const line of lines(result)) {
      const match = / offset=(\d+) totalChars=65000 text=(.*)$/.exec(line);
      assert.ok(match);
      assert.equal(Number(match[1]), recovered.length);
      recovered += JSON.parse(match[2]);
    }
    if (!result.structured.hasMore) break;
    result = await f.read({ cursor: result.structured.nextCursor });
  }
  assert.equal(recovered, source);
  assert.ok(calls <= 11);
  assert.equal(f.reads(), 1);
  f.snapshots.clear('a');
});

test('empty results distinguish no matches, empty trees, and capture omissions', async () => {
  const empty = fixture([]);
  assert.equal((await empty.read()).structured.emptyReason, 'empty_accessibility_tree');
  assert.equal((await empty.read({ query: 'missing' })).structured.emptyReason, 'no_matches');
  empty.snapshots.clear('a');
  const f = fixture(Array.from({ length: 3000 }, (_, i) => node(i + 1, 'button', `${i} ${'中'.repeat(400)}`)));
  const result = await f.read();
  assert.equal(result.structured.matchedNodes, 3000);
  assert.equal(result.structured.captureTruncated, true);
  assert.ok(result.structured.omittedNodes > 0);
  assert.match(result.text, /Narrow with rootUid/);
  assert.equal((await f.read({ query: '2999' })).structured.returned, 1, 'omitted nodes remain available by a focused query');
  f.snapshots.clear('a');
});

test('cursor isolation, tampering, expiration, replacement and document changes fail explicitly', async t => {
  const f = fixture([node(1, 'button', 'A'), node(2, 'button', 'B')]);
  const first = await f.read({ limit: 1 });
  const input = { cursor: first.structured.nextCursor };
  await assert.rejects(f.read(input, 'b'), { code: 'snapshot_cursor_expired' });
  await assert.rejects(f.read(input, 'a', 2), { code: 'snapshot_cursor_expired' });
  await assert.rejects(f.read({ cursor: input.cursor.replace('.1.', '.0.') }), { code: 'snapshot_cursor_expired' });
  assert.equal((await f.read(input)).structured.returned, 1);
  await f.read({ limit: 1 });
  await assert.rejects(f.read(input), { code: 'snapshot_cursor_expired' });
  const next = await f.read({ limit: 1 });
  f.navigate();
  await assert.rejects(f.read({ cursor: next.structured.nextCursor }), { code: 'snapshot_document_changed' });
  const beforeExpiry = await f.read({ limit: 1 });
  const later = Date.now() + 181_000;
  t.mock.method(Date, 'now', () => later);
  await assert.rejects(f.read({ cursor: beforeExpiry.structured.nextCursor }), { code: 'snapshot_cursor_expired' });
  f.snapshots.clear('a');
});

test('the cache has a global budget, with no unbounded per-session retention', async () => {
  const f = fixture(Array.from({ length: 800 }, (_, i) => node(i + 1, 'button', `${i} ${'中'.repeat(400)}`)));
  const old = await f.read({ limit: 1 }, 'scope0');
  for (let i = 1; i <= 5; i++) await f.read({ limit: 1 }, `scope${i}`);
  await assert.rejects(f.read({ cursor: old.structured.nextCursor }, 'scope0'), { code: 'snapshot_cursor_expired' });
  for (let i = 0; i <= 5; i++) f.snapshots.clear(`scope${i}`);
});

test('snapshot schema prevents ambiguous cursor queries and unrestricted full-page text dumps', () => {
  assert.equal(snapshotSchema.safeParse({ cursor: 'abc', query: 'x' }).success, false);
  assert.equal(snapshotSchema.safeParse({ fullText: true }).success, false);
  assert.equal(snapshotSchema.safeParse({ limit: 101 }).success, false);
  assert.equal(snapshotSchema.safeParse({ rootUid: 'cb_1', fullText: true }).success, true);
  assert.equal(snapshotSchema.safeParse({ inspectLimit: 21 }).success, false);
  assert.equal(snapshotSchema.safeParse({ cursor: 'abc', interactiveOnly: false }).success, false);
  assert.equal(snapshotSchema.safeParse({ cursor: 'abc', inspectLimit: 1 }).success, false);
});

test('AX false, mixed, typed popup, numeric and related-node states survive compact and full-text views', async () => {
  const properties = [
    { name: 'expanded', value: { value: false } }, { name: 'checked', value: { value: 'mixed' } },
    { name: 'haspopup', value: { value: 'menu' } }, { name: 'level', value: { value: 2 } },
    { name: 'controls', value: { relatedNodes: [{ backendDOMNodeId: 99 }] } },
  ];
  const f = fixture([node(1, 'button', 'Menu', [], { properties })]);
  for (const input of [{}, { rootUid: 'cb_1', fullText: true }]) {
    const result = await f.read(input);
    for (const expected of ['expanded:false', 'checked:"mixed"', 'haspopup:"menu"', 'level:2', 'controls:[cb_99]']) assert.ok(result.text.includes(expected), result.text);
    assert.equal(result.structured.virtualizedTotal, 'unknown');
  }
  f.snapshots.clear('a');
});

test('interactive filtering retains disabled candidates and focusable custom elements without static prose', async () => {
  const f = fixture([node(1,'button','Disabled',[],{properties:[{name:'disabled',value:{value:true}}]}),
    node(2,'generic','Custom',[],{properties:[{name:'focusable',value:{value:true}}]}),
    node(3,'StaticText','Prose'),node(4,'combobox','Choose'),node(5,'generic','Ordinary')]);
  const result = await f.read({ interactiveOnly: true });
  assert.equal(result.structured.matchedNodes, 3);
  assert.match(result.text, /Disabled/); assert.match(result.text, /Custom/);
  assert.doesNotMatch(result.text, /Prose|Ordinary/);
  f.snapshots.clear('a');
});

test('geometry inspection is limited to first-page candidates and cached, with unchecked rows explicit', async () => {
  const f = fixture(Array.from({length:1000},(_,i)=>node(i+1,'button',`Candidate ${i}`)));
  let resolved = 0, released = 0;
  const command = async (name, params) => {
    if (name==='DOM.resolveNode') { resolved++; return {object:{objectId:`node-${params.backendNodeId}`}}; }
    if (name==='Runtime.callFunctionOn') return {result:{value:{connected:true,hasArea:true,hidden:false,pointerEvents:'auto'}}};
    if (name==='Runtime.releaseObject') { released++; return {}; }
    return f.command(name);
  };
  const first = await f.snapshots.read(command, 'a', 1, {interactiveOnly:true,inspectLimit:20,limit:2});
  assert.equal(resolved, 2); assert.equal(released, 2);
  assert.equal(first.structured.inspection.checkedNodes, 2);
  assert.match(first.text, /hitTest":"not_checked/);
  const second = await f.snapshots.read(command,'a',1,{cursor:first.structured.nextCursor});
  assert.doesNotMatch(second.text, /observation=/);
  assert.match(second.text, /without observation were not inspected/);
  assert.equal(resolved, 2);
  assert.deepEqual(await f.snapshots.read(command,'a',1,{cursor:first.structured.nextCursor}),second);
  assert.ok(JSON.stringify(second).length < 10000);
  f.snapshots.clear('a');
});

test('the public MCP result delivers each page text once and releases cursors with the browser', async () => {
  const f = fixture(Array.from({ length: 100 }, (_, i) => node(i + 1, 'button', `UNIQUE-CONTENT-${i}`)));
  const server = createCardbushBrowserServer({ connector: async (method, params) => {
    if (method === 'tabs.list') return [{ id: 42, active: true }];
    if (method === 'debugger.detachScope') return {};
    return f.command(params.command);
  } });
  const context = { mcpReq: { signal: new AbortController().signal, _meta: { cardbush_session_id: 'fixture' } } };
  const result = await server._registeredTools.take_snapshot.handler({ limit: 3 }, context);
  assert.equal(result.isError, undefined);
  assert.equal(JSON.stringify(result).split('UNIQUE-CONTENT-0').length - 1, 1);
  assert.equal(result.structuredContent.snapshot, undefined);
  assert.ok(result.structuredContent.nextCursor);
  await server._registeredTools.release_browser.handler({}, context);
  const expired = await server._registeredTools.take_snapshot.handler({ cursor: result.structuredContent.nextCursor }, context);
  assert.equal(expired.structuredContent.error.code, 'snapshot_cursor_expired');
});

test('MCP negotiation publishes the paging schema and transports text, cursor and scope metadata intact', async () => {
  const f = fixture([node(1, 'button', 'Transport row one'), node(2, 'button', 'Transport row two')]);
  const server = createCardbushBrowserServer({ connector: async (method, params) => {
    assert.equal(params.scopeId, 'protocol-fixture');
    if (method === 'tabs.list') return [{ id: 42, active: true }];
    if (method === 'debugger.detachScope') return {};
    return f.command(params.command);
  } });
  const client = new Client({ name: 'snapshot-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  try {
    await client.connect(clientTransport);
    const catalog = await client.listTools();
    assert.deepEqual(catalog.tools.filter(t => t._meta?.['cardbush/entry_points'])
      .map(t => [t.name, t._meta['cardbush/entry_points']]), [['new_page', ['new_page', 'take_snapshot']]]);
    const schema = catalog.tools.find(tool => tool.name === 'take_snapshot').inputSchema;
    assert.match(schema.properties.roles.description, /StaticText/);
    assert.match(schema.properties.roles.description, /link/);
    assert.match(schema.properties.fullText.description, /rootUid/);
    assert.ok(schema.properties.cursor);
    assert.ok(schema.properties.fullText);
    assert.equal(schema.additionalProperties, false);
    const _meta = { cardbush_session_id: 'protocol-fixture' };
    for (const input of [{ name: 'take_snapshot', arguments: { query: 'row', limit: 1 } }, { qurey: 'row' }]) {
      const rejected = await client.callTool({ name: 'take_snapshot', arguments: input, _meta });
      assert.equal(rejected.isError, true, JSON.stringify(rejected));
      assert.match(rejected.content[0].text, /[Uu]nrecognized|[Uu]nknown/);
    }
    assert.equal(f.reads(), 0, 'bad arguments cannot trigger an unfiltered page read');
    const first = await client.callTool({ name: 'take_snapshot', arguments: { limit: 1 }, _meta });
    assert.equal(first.isError, undefined, JSON.stringify(first));
    assert.equal(JSON.stringify(first).split('Transport row one').length - 1, 1);
    const second = await client.callTool({ name: 'take_snapshot', arguments: { cursor: first.structuredContent.nextCursor }, _meta });
    assert.match(second.content[0].text, /Transport row two/);
    assert.equal(second.structuredContent.hasMore, false);
    await client.callTool({ name: 'release_browser', arguments: {}, _meta });
  } finally { await client.close(); await server.close(); }
});
