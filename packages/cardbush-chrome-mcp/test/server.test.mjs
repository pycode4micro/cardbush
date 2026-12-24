import assert from 'node:assert/strict';
import * as browserApi from '../dist/index.js';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import path from 'node:path';
import test from 'node:test';

import { createCardbushBrowserServer } from '../dist/index.js';
import { BrowserConnectorError } from '../dist/bridgeClient.js';

test('existing MCP consumers keep the same factory and error identity through legacy exports', () => {
  assert.equal(browserApi.createCardbushChromeServer, browserApi.createCardbushBrowserServer);
  assert.equal(browserApi.requestChromeConnector, browserApi.requestBrowserConnector);
  assert.equal(browserApi.ChromeConnectorError, browserApi.BrowserConnectorError);
  assert.ok(new browserApi.ChromeConnectorError('fixture', 'fixture') instanceof BrowserConnectorError);
});

test('keeps the established Chrome DevTools tool vocabulary', () => {
  const tools = Object.keys(createCardbushBrowserServer()._registeredTools);
  assert.deepEqual(tools, [
    'list_browsers',
    'select_browser',
    'list_pages',
    'select_page',
    'new_page',
    'close_page',
    'navigate_page',
    'take_snapshot',
    'click',
    'fill',
    'upload_file',
    'type_text',
    'press_key',
    'scroll',
    'handle_dialog',
    'list_network_requests',
    'hover',
    'resize_page',
    'take_screenshot',
    'export_image',
    'evaluate_script',
    'download_file',
    'download_status',
    'cancel_download',
    'wait_for',
    'release_browser',
  ]);
  assert.equal(createCardbushBrowserServer()._registeredTools.list_pages.annotations.readOnlyHint, true);
  assert.equal(createCardbushBrowserServer()._registeredTools.close_page.annotations.destructiveHint, true);
  assert.equal(createCardbushBrowserServer()._registeredTools.handle_dialog.annotations.destructiveHint, true);
  assert.equal(createCardbushBrowserServer()._registeredTools.list_network_requests.annotations.readOnlyHint, true);
});

test('key and dialog input is explicit, scoped and never falls back to a first character', async () => {
  const commands = [];
  const tools = createCardbushBrowserServer({ connector: async (method, input) => {
    if (method === 'tabs.list') return [{id: 9, active: true}];
    assert.equal(input.tabId, 9);
    assert.equal(input.scopeId, 'unit');
    commands.push(input);
    return {};
  } })._registeredTools;
  const context = { mcpReq: { signal: new AbortController().signal, _meta: { cardbush_session_id: 'unit' } } };
  for (const key of ['NotAKey', 'Ctrl+', 'Control+Ctrl+A', 'Shift+Unknown', 'constructor', 'F25']) {
    assert.equal((await tools.press_key.handler({key}, context)).isError, true);
  }
  assert.equal((await tools.handle_dialog.handler({action:'dismiss',promptText:'ignored'}, context)).isError, true);
  assert.equal(commands.length, 0);
  for (const [key,code,mods] of [['Ctrl+A','KeyA',2], ['End','End',0], ['Ctrl+Shift+K','KeyK',10], ['F5','F5',0], ['PageDown','PageDown',0]]) {
    await tools.press_key.handler({key}, context);
    assert.deepEqual(commands.splice(0).map(x=>[x.commandParams.type,x.commandParams.code,x.commandParams.modifiers,x.commandParams.text]),
      [['keyDown',code,mods,undefined],['keyUp',code,mods,undefined]]);
  }
  await tools.handle_dialog.handler({action:'accept',promptText:'ok'}, context);
  assert.equal(commands[0].command,'Page.handleJavaScriptDialog');
  assert.deepEqual(commands[0].commandParams,{accept:true,promptText:'ok'});
});

test('resource diagnostics recheck page-supplied data, strip sensitive fields and reject stale markers', async () => {
  const item = { sameOrigin:false,resourceType:'fetch',start:16,duration:3,status:200,url:'private',headers:'private' };
  let response = { result:{ value:{timeOrigin:10,observedAt:20,items:[item,item],cookie:'private'} } };
  const tools = createCardbushBrowserServer({connector:async method => method==='tabs.list' ? [{id:1,active:true}] : response})._registeredTools;
  const context = { mcpReq:{signal:new AbortController().signal,_meta:{cardbush_session_id:'unit'}} };
  const observe = args => tools.list_network_requests.handler(args,context);
  const result = await observe({limit:1});
  assert.doesNotMatch(JSON.stringify(result),/private/);
  assert.equal(result.structuredContent.items.length,1);
  assert.equal(result.structuredContent.items[0].status,null);
  for(const filter of [{resourceType:'img'},{status:200},{after:17,timeOrigin:10}])
    assert.deepEqual((await observe(filter)).structuredContent.items,[]);
  assert.equal((await observe({after:1})).structuredContent.error.code,'network_marker_incomplete');
  assert.equal((await observe({after:1,timeOrigin:9})).structuredContent.error.code,'wait_document_changed');
  response = { exceptionDetails:{text:'private'} };
  const invalid = await observe({});
  assert.equal(invalid.structuredContent.error.code,'network_observation_invalid');
  assert.doesNotMatch(JSON.stringify(invalid),/private/);
});

test('screenshot failure feedback is scoped, preserves native images, and resets after recovery', async t => {
  const artifactsDirectory = await mkdtemp(path.join(tmpdir(), 'cardbush-capture-test-'));
  t.after(() => rm(artifactsDirectory, { recursive: true, force: true }));
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'white' } }).png().toBuffer();
  let succeeds = false;
  let submitted = 0;
  const connector = async (method, params, options) => {
    if (method === 'tabs.list') return [{ id: 42, active: true, title: 'test' }];
    if (method === 'debugger.detachScope') return { detached: true };
    if (params.command === 'Runtime.evaluate') return { result: { value: { width: 1280, height: 800, deviceScaleFactor: 1 } } };
    assert.equal(params.command, 'Page.captureScreenshot');
    submitted++;
    const diagnostics = { requestId: 'sample', method, command: params.command, tabId: 42,
      elapsedMs: 25_000, stage: 'command_pending', stages: [{ stage: 'command_pending', elapsedMs: 1 }] };
    options.onDiagnostics?.(diagnostics);
    if (!succeeds) throw new BrowserConnectorError('screenshot_timeout', 'capture timed out', { diagnostics });
    return { data: png.toString('base64') };
  };
  const server = createCardbushBrowserServer({ connector, artifactsDirectory });
  const context = id => ({ mcpReq: { signal: new AbortController().signal, _meta: { cardbush_session_id: id } } });
  const capture = (id, format = 'png') => server._registeredTools.take_screenshot.handler({ format }, context(id));
  const first = await capture('a');
  assert.equal(first.isError, true);
  assert.equal(first.structuredContent.error.details.consecutiveFailures, 1);
  assert.equal(first.structuredContent.error.details.recovery, undefined);
  const repeated = await capture('a', 'jpeg');
  assert.equal(repeated.structuredContent.error.details.consecutiveFailures, 2);
  assert.equal(repeated.structuredContent.error.details.timings.connector.stage, 'command_pending');
  assert.match(repeated.structuredContent.error.details.recovery, /different preview route/);
  assert.equal((await capture('a:child')).structuredContent.error.details.consecutiveFailures, 1);
  succeeds = true;
  const successful = await capture('a');
  assert.equal(successful.content[1].data, png.toString('base64'));
  assert.equal(successful.structuredContent.bytes, png.length);
  assert.ok(successful.structuredContent.timings.elapsedMs >= 0);
  succeeds = false;
  assert.equal((await capture('a')).structuredContent.error.details.consecutiveFailures, 1);
  assert.equal((await capture('a:child')).structuredContent.error.details.consecutiveFailures, 2);
  await server._registeredTools.release_browser.handler({}, context('a'));
  assert.equal((await capture('a')).structuredContent.error.details.consecutiveFailures, 1);
  assert.equal(submitted, 7, 'feedback never silently retries or hard-blocks tool calls');
});

test('hidden CardBush pages keep visibility guidance after repeated screenshot failures', async () => {
  const connector = async (method, params) => {
    if (method === 'tabs.list') return [{ id: 42, active: false, selected: true, visible: false, browser: 'cardbush', title: 'Background' }];
    if (params.command === 'Runtime.evaluate') return { result: { value: { width: 1280, height: 800, deviceScaleFactor: 1 } } };
    assert.equal(params.command, 'Page.captureScreenshot');
    throw new BrowserConnectorError('cardbush_page_not_visible', 'Show the original tab.', { inputDispatched: false });
  };
  const server = createCardbushBrowserServer({ connector });
  const context = { mcpReq: { signal: new AbortController().signal, _meta: { cardbush_session_id: 'background' } } };
  const listed = await server._registeredTools.list_pages.handler({}, context);
  assert.equal(listed.structuredContent.pages[0].visible, false);
  assert.equal(listed.structuredContent.selectedPageId, 42);
  assert.match(listed.content[0].text, /CardBush; not visible/);
  for (const format of ['png', 'jpeg']) {
    const result = await server._registeredTools.take_screenshot.handler({ format }, context);
    assert.equal(result.structuredContent.error.code, 'cardbush_page_not_visible');
    assert.equal(result.structuredContent.error.details.inputDispatched, false);
    assert.match(result.structuredContent.error.details.recovery, /Show the owning CardBush conversation/);
    assert.doesNotMatch(result.structuredContent.error.details.recovery, /release\/reconnect/);
  }
});

test('ships a stable MV3 extension using debugger and paired loopback WebSocket', async () => {
  const extensionPath = path.resolve(import.meta.dirname, '../../../assets/plugins/browser/extension');
  const manifestPath = path.join(extensionPath, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, '116');
  assert.deepEqual(manifest.background, { service_worker: 'background.js' });
  assert.ok(manifest.permissions.includes('debugger'));
  assert.ok(!manifest.permissions.includes('nativeMessaging'));
  assert.match(manifest.content_security_policy.extension_pages, /connect-src ws:\/\/127\.0\.0\.1:\*/);
  assert.ok(!manifest.host_permissions?.length);
  assert.ok(manifest.permissions.includes('tabGroups'));
  assert.ok(!manifest.permissions.includes('activeTab'));
  assert.ok(manifest.key);
  assert.deepEqual(manifest.icons, {
    16: 'icons/cardbush-16.png',
    32: 'icons/cardbush-32.png',
    48: 'icons/cardbush-48.png',
    128: 'icons/cardbush-128.png',
  });
  assert.deepEqual(manifest.action.default_icon, manifest.icons);

  for (const [size, iconPath] of Object.entries(manifest.icons)) {
    const icon = await readFile(path.join(extensionPath, iconPath));
    assert.deepEqual(icon.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(icon.readUInt32BE(16), Number(size));
    assert.equal(icon.readUInt32BE(20), Number(size));
  }
});
