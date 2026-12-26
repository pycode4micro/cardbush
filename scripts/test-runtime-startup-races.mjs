import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

// Execute the desktop's real initialization and IPC handlers with controlled
// service boundaries. No user profile, network, model, or sandbox is touched.
const source = ts.createSourceFile('main.ts', readFileSync('electron/main.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const names = ['runtimeShutdownFailure', 'assertRuntimeServicesRunning', 'ensureRuntimeServicesReady', 'ensureRuntimeHostReady', 'startRuntimeServices',
  'disposeRuntimeServices', 'settleRuntimeCleanup', 'closeRuntimeBridges', 'shutdownDesktopHosts', 'initializeRuntimeHost', 'prepareRuntimeHost',
  'withRuntimeStartupTimeout', 'initializeProductHost', 'startRuntimeAutomations', 'verifyPackagedCatalog', 'withPackagedSmokeTimeout', 'runtimeStartupStep', 'contextWebhookHost', 'requestAppQuit'];
const functions = names.map(name => {
  const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.ok(declaration, name); return declaration.getText(source);
});
const handlers = ['automation:command', 'cardbush-product-host:command', 'app:retry-runtime',
  'plugins:troubleshooting-context', 'plugins:save-connections', 'mcp:connection-action', 'webhooks:command'];
const registrations = handlers.map(channel => {
  const statement = source.statements.find(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(source) === 'ipcMain.handle' && node.expression.arguments[0]?.text === channel);
  assert.ok(statement, channel); return statement.getText(source);
});
const quitRegistration = source.statements.find(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
  && node.expression.expression.getText(source) === 'app.on' && node.expression.arguments[0]?.text === 'before-quit'
  && node.getText(source).includes('hostShutdownComplete'));
assert.ok(quitRegistration, 'desktop shutdown registration');
const shutdownError = source.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'RuntimeShutdownError');
assert.ok(shutdownError, 'Runtime shutdown error');
const code = ts.transpileModule([shutdownError.getText(source), ...functions, ...registrations, quitRegistration.getText(source)].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  transformers: { before: [context => root => ts.visitNode(root, function visit(node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      return ts.factory.updateCallExpression(node, ts.factory.createIdentifier('loadModule'), undefined, node.arguments);
    }
    return ts.visitEachChild(node, visit, context);
  })] },
}).outputText;
const preload = ts.transpileModule(readFileSync('electron/preload.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(timeout = 2000) {
  const gates = {}, controllers = [], managers = [], browserEndpoints = [], products = [], calls = [], statuses = [], warnings = [], ipc = new Map();
  const catalogSubscriptions = [], windowEvents = [], errors = [], quitEvents = [];
  const wait = name => gates[name]?.promise ?? Promise.resolve();
  class Controller {
    disposed = false;
    constructor(options) { this.options = options; controllers.push(this); this.boot = wait('worker'); this.stopped = deferred(); }
    async start() { await Promise.race([this.boot, this.stopped.promise]); if (this.disposed) throw Error('disposed'); }
    dispose() { this.disposed = true; this.stopped.resolve(); }
    async command(message) { await this.start(); calls.push(message); return { ok: true, result: message.operationId }; }
  }
  class Product {
    constructor(options) { this.options = options; products.push(this); }
    async stopMaintenance() { this.maintenanceStops = (this.maintenanceStops ?? 0) + 1; }
    commands = [];
    async execute(input) { this.commands.push(input); await wait('apps'); return input; }
    async shutdown() { await this.stopMaintenance(); }
    async refreshMcp(_uninstall, _update, signal) { this.refreshSignal = signal; this.refreshCount = (this.refreshCount ?? 0) + 1; await wait('refresh'); signal?.throwIfAborted(); }
    async pluginTroubleshootingContext() { return 'troubleshooting'; }
    async savePluginConnections() { return 'connections'; }
    async resolveWebhookModel(id, language) { this.resolutions ??= []; this.resolutions.push({ id, language }); return { model: 'current-model', binding: { bindingId: id, revision: 'current-revision' } }; }
  }
  const context = {
    Promise, Date, Error, AbortController, setTimeout, clearTimeout,
    console: { warn(...args) { warnings.push(args); }, error(...args) { errors.push(args); } }, path, pathToFileURL, __dirname: '/fixture',
    process: { env: {}, platform: 'win32', arch: 'x64', resourcesPath: '/resources' },
    app: { getPath: () => '/profile', getAppPath: () => '/app', commandLine: { getSwitchValue: () => '' },
      on(name, listener) { assert.equal(name, 'before-quit'); this.beforeQuit = listener; },
      quit() {
        let prevented = false;
        this.beforeQuit({ preventDefault() { prevented = true; } });
        quitEvents.push(prevented ? 'waiting' : 'exited');
      },
      exit() { quitEvents.push('forced'); },
    },
    browserConnectorDataRoot: () => '/connector-profile',
    cardbushRuntimeIsPackaged: false, packagedSmokeMode: false, assistantResident: false, residentBootTimer: undefined, runtimeServicesStartupTimeoutMs: timeout,
    runtimeServicesInitialization: null, runtimeServicesAbort: null, runtimeServicesStopping: false, isQuitting: false, runtimeAutomationStartup: null,
    packagedCatalogSubmission: undefined,
    hostShutdownComplete: false, hostShutdownPromise: null, tray: null, startupRevealFallback: null,
    closeHostProcesses() {}, localModelAccessBroker: undefined, openAiAccountPromise: undefined, siwcAccountsPromise: undefined,
    modelPreviewService: undefined, assetCatalog: undefined, agentConnectionsPromise: undefined, sshConnectionsPromise: undefined, pluginNetworkPromise: undefined,
    nativeText: () => key => { assert.equal(key, 'main.runtimeShuttingDown'); return 'CardBush Runtime is shutting down.'; },
    contextWebhookHostPromise: undefined, webhookHosts: [],
    runtimeStartupStatus: { phase: 'initializing', attempt: 0 }, runtimeHostController: null,
    productHostController: null, sandboxSetup: undefined, productMcpManagement: null,
    runtimeHostIpc: { reset() {} }, disposeCapabilityCatalogWatcher: undefined,
    browserConnectorBroker: null, browserUseEndpoint: null, browserUseRouter: async () => ({}), bushRuntimeIpcProtocol: 'bush.runtime_ipc.v1',
    publishRuntimeStartupStatus(status) { context.runtimeStartupStatus = status; statuses.push(status); },
    dependentStarts: [], startupSteps: [],
    async embodiedHost() { context.dependentStarts.push(context.runtimeStartupStatus.phase); },
    appendDebugLog(_scope, entry) { context.startupSteps.push(entry); },
    registerDesktopControlMonitor() {}, disposeDesktopControlMonitor() {},
    resolveBundledRipgrepPath: () => undefined, productSkillRoots: () => [], productPluginRoots: () => [],
    visualThemeContextPath: () => '/theme', browserConfigurationPath: () => '/browser', productAppsConfigPath: () => '/apps',
    platformFeatures: () => ({}), productAppsConfig: () => ({}), appLogsDir: () => '/logs',
    bundledProductSkillRoot: () => '/skills', legacyBushserverModelConfigPaths: () => [],
    clearApplicationCaches() {}, syncBrowserConnectorPlugin: async () => {}, refreshPluginUiNetwork: async () => {},
    watchCapabilityCatalog(_roots, notify) {
      const changed = (reason = 'changed') => notify(reason);
      const watcher = { changed, disposed: false };
      catalogSubscriptions.push(watcher);
      return () => { watcher.disposed = true; };
    },
    BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, close: () => quitEvents.push('window closed') }] },
    sendToLiveRenderer(_window, channel) { windowEvents.push(channel); },
    desktopHomeLibrary: () => ({}), pluginMarkets: {},
    assistantWindow: null, requireAppFrame() { return {}; }, assertMainWindowSender() {}, assertRuntimeRendererSender() {},
    randomUUID: (() => { let id = 0; return () => `operation-${++id}`; })(),
    ipcMain: { handle: (channel, fn) => ipc.set(channel, fn) },
    async loadModule(url) {
      if (url.endsWith('contextWebhookRuntime.mjs')) return import('../dist-electron/contextWebhookRuntime.mjs');
      if (url.endsWith('contextWebhookHost.mjs')) return { ContextWebhookHost: class {
        constructor(_root, _secrets, runtime) { this.runtime = runtime; context.webhookHosts.push(this); }
        async start() { this.listening = true; return this; }
        async command(input) { return { listening: this.listening, sessionId: input.sessionId }; }
      } };
      if (url.endsWith('sandboxSetup.mjs')) {
        await wait('sandbox-import');
        return { SandboxSetup: class {
          async get() { await wait('probe'); return { state: 'ready' }; }
          dispose() { this.disposed = true; }
        } };
      }
      if (url.endsWith('productMcpManagement.mjs')) return { async startProductMcpManagement() {
        const manager = { url: 'fixture', token: 'fixture', closed: 0, async close() { this.closed++; await wait('close'); } };
        managers.push(manager); await wait('management'); return manager;
      } };
      if (url.endsWith('runtimeHostController.mjs')) return { RuntimeUtilityProcessController: Controller };
      if (url.endsWith('browserUseHost.mjs')) return { async startBrowserUseHost() {
        const endpoint = { url: 'fixture-browser', token: 'fixture-browser', closed: 0, async close() { this.closed++; } };
        browserEndpoints.push(endpoint); await wait('browser'); return endpoint;
      } };
      if (url.endsWith('productHostController.mjs')) { await wait('product-import'); return { ElectronProductHostController: Product }; }
      throw Error(`Unexpected module ${url}`);
    },
  };
  vm.runInNewContext(code, context);
  const invoke = (channel, ...args) => ipc.get(channel)({ sender: { id: 1 } }, ...args);
  const renderer = {};
  vm.runInNewContext(preload, { exports: {}, Error, process: context.process, require(name) {
    assert.equal(name, 'electron');
    return { ipcRenderer: { invoke }, contextBridge: { exposeInMainWorld(name, api) { renderer[name] = api; } } };
  } });
  return { context, gates, controllers, managers, browserEndpoints, products, calls, statuses, warnings, errors, invoke, renderer, catalogSubscriptions, windowEvents, quitEvents };
}

test('early desktop requests wait for one boot and each dispatches once', async () => {
  const f = fixture(); f.gates['sandbox-import'] = deferred();
  let settled = 0;
  const requests = [f.invoke('automation:command', { action: 'reminder' }),
    f.invoke('automation:command', { action: 'list' }),
    f.invoke('cardbush-product-host:command', { kind: 'model.list' }),
    f.invoke('plugins:troubleshooting-context', 'p', 'c'), f.invoke('plugins:save-connections', {}),
    f.invoke('mcp:connection-action', 'mcp', 'reconnect'),
    ...Array.from({ length: 20 }, () => f.context.ensureRuntimeHostReady())].map(p => p.then(value => { settled++; return value; }));
  await flush(); assert.equal(settled, 0); assert.equal(f.context.runtimeStartupStatus.attempt, 1);
  assert.equal(f.context.dependentStarts.length, 0, 'dependent services cannot compete with Runtime initialization');
  f.gates['sandbox-import'].resolve(); await Promise.all(requests);
  assert.equal(f.controllers.length, 1); assert.equal(f.context.runtimeStartupStatus.phase, 'ready');
  assert.deepEqual(f.context.dependentStarts, ['ready']);
  assert.ok(f.context.startupSteps.some(entry => entry.step === 'worker-ready' && entry.stage === 'runtime-step-completed'));
  assert.equal(f.calls.filter(item => item.command.kind === 'runtime.automation').length, 2);
  assert.equal(f.calls.filter(item => item.command.kind === 'runtime.mcp_reconnect').length, 1);
  await f.context.startRuntimeServices(); assert.equal(f.controllers.length, 1);
});

test('a 20.776 s startup probe and late EBUSY cannot block IPC or restart a healthy desktop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = fixture(15_000);
  f.gates.probe = deferred();
  const reads = Promise.all([f.context.ensureRuntimeHostReady(), f.invoke('cardbush-product-host:command', { kind: 'model.list' })]);
  await flush();
  assert.equal(f.context.runtimeStartupStatus.phase, 'ready');
  const [controller, models] = await reads;
  assert.equal(models.kind, 'model.list');
  assert.equal(controller.options.env.CARDBUSH_SANDBOX_STARTUP_CHECK, '1');
  const policy = controller.options.onMcpHostRequest('sandbox.initialized', {});
  let resolved = false;
  policy.then(() => { resolved = true; });
  t.mock.timers.tick(15_446); await flush();
  assert.equal(resolved, false);
  assert.equal(f.context.runtimeStartupStatus.phase, 'ready');
  assert.deepEqual(f.context.dependentStarts, ['ready']);
  t.mock.timers.tick(5_330);
  f.gates.probe.reject(Object.assign(new Error('probe cleanup'), { code: 'EBUSY' }));
  assert.equal(await policy, 'blocked');
  assert.equal(f.warnings.at(-1)[1].code, 'EBUSY');
  assert.ok(f.context.startupSteps.some(entry => entry.step === 'sandbox-check' && entry.stage === 'runtime-step-failed' && entry.elapsedMs === 20_776));
  assert.ok(!f.context.startupSteps.some(entry => entry.stage === 'runtime-phase-timeout'));
  assert.equal(await f.context.ensureRuntimeHostReady(), controller);
  assert.equal(f.controllers.length, 1);
  assert.equal(f.context.runtimeStartupStatus.attempt, 1);
  assert.equal(f.errors.length, 0);
});

test('shutdown cancels a background probe without waiting for the shell or republishing readiness', async () => {
  const f = fixture();
  f.gates.probe = deferred();
  await f.context.ensureRuntimeHostReady();
  const readyCount = f.statuses.length;
  await f.context.shutdownDesktopHosts();
  assert.equal(f.context.sandboxSetup.disposed, true);
  await assert.rejects(f.context.ensureRuntimeHostReady(), /shutting down/);
  assert.equal(f.products[0].maintenanceStops, 1);
  f.gates.probe.resolve(); await flush();
  assert.equal(f.statuses.length, readyCount);
  assert.deepEqual(f.context.dependentStarts, ['ready']);
});

test('failed boot retains the cause, background reads never retry, explicit retry is single-flight', async () => {
  const f = fixture(); f.gates.worker = deferred();
  const failed = assert.rejects(f.invoke('automation:command', { action: 'list' }), /fixture worker refused to start/);
  await flush(); f.gates.worker.reject(Error('fixture worker refused to start')); await failed;
  const old = f.controllers[0]; assert.equal(old.disposed, true);
  assert.equal(f.context.dependentStarts.length, 0, 'failed startup must not launch dependent services');
  await Promise.all(Array.from({ length: 30 }, () => assert.rejects(f.context.ensureRuntimeHostReady(), /fixture worker refused to start/)));
  assert.equal(f.controllers.length, 1); assert.equal(f.context.runtimeStartupStatus.attempt, 1);
  f.gates.worker = deferred(); f.gates.close = deferred();
  // Exercise the cleanup await on a retry as well as the worker await.
  f.context.productMcpManagement = { close: () => f.gates.close.promise };
  const retries = Array.from({ length: 10 }, () => f.invoke('app:retry-runtime'));
  await flush(); assert.equal(f.context.runtimeStartupStatus.attempt, 2);
  f.gates.close.resolve(); await flush();
  assert.equal(f.controllers.length, 2);
  f.gates.worker.resolve(); await Promise.all(retries);
  assert.equal(f.context.runtimeStartupStatus.phase, 'ready');
  assert.deepEqual(f.context.dependentStarts, ['ready'], 'explicit retry restores dependent services after readiness');
  await f.invoke('automation:command', { action: 'list' });
  assert.equal(f.calls.filter(item => item.command.kind === 'runtime.automation').length, 1, 'the failed request was not replayed');
});

test('cold preparation cannot consume worker or settings readiness budgets', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = fixture(1000);
  for (const stage of ['sandbox-import', 'worker', 'apps']) f.gates[stage] = deferred();
  const outcome = f.context.ensureRuntimeHostReady().then(controller => ({ controller }), error => ({ error }));
  await flush();
  t.mock.timers.tick(700); f.gates['sandbox-import'].resolve(); await flush();
  assert.equal(f.controllers.length, 1);
  t.mock.timers.tick(18_000); await flush();
  assert.equal(f.context.runtimeStartupStatus.phase, 'initializing', 'a cold worker can exceed both former deadlines after product startup');
  assert.equal(f.controllers[0].disposed, false);
  f.gates.worker.resolve(); await flush();
  t.mock.timers.tick(700); await flush();
  assert.equal(f.context.runtimeStartupStatus.phase, 'initializing', 'settings readiness starts a separate bounded phase');
  assert.equal(f.context.dependentStarts.length, 0);
  f.gates.apps.resolve();
  const result = await outcome;
  assert.equal(result.error, undefined);
  assert.equal(result.controller, f.controllers[0]);
  assert.equal(f.context.runtimeStartupStatus.phase, 'ready');
  assert.equal(f.context.runtimeStartupStatus.elapsedMs, 19_400);
  assert.equal(f.context.runtimeStartupStatus.attempt, 1, 'slow preparation needs no retry');
  assert.deepEqual(f.context.dependentStarts, ['ready']);
});

for (const stage of ['sandbox-import', 'management', 'browser', 'product-import', 'worker', 'apps']) {
  test(`timeout during ${stage} cannot publish an old host after retry`, async () => {
    const f = fixture(30); const oldGate = deferred(); f.gates[stage] = oldGate;
    const outcome = assert.rejects(f.context.ensureRuntimeHostReady(), /did not become ready within 30ms/);
    if (stage === 'worker') {
      await flush();
      oldGate.reject(Error('Runtime Utility Process did not become ready within 30ms (last startup stage: spawned).'));
    }
    await outcome;
    assert.equal(f.context.runtimeStartupStatus.phase, 'error');
    if (stage === 'worker') assert.ok(f.context.startupSteps.some(entry => entry.stage === 'runtime-step-failed' && entry.step === 'worker-ready'));
    else {
      const phase = stage === 'apps' ? 'settings' : stage === 'product-import' ? 'product-host' : 'preparation';
      assert.ok(f.context.startupSteps.some(entry => entry.stage === 'runtime-phase-timeout' && entry.phase === phase));
    }
    const oldControllers = [...f.controllers], oldManagers = [...f.managers], oldBrowserEndpoints = [...f.browserEndpoints];
    delete f.gates[stage]; f.context.runtimeServicesStartupTimeoutMs = 2000;
    await f.invoke('app:retry-runtime');
    const current = f.context.runtimeHostController, product = f.context.productHostController;
    const count = f.controllers.length;
    oldGate.resolve(); await flush(); await flush();
    assert.equal(f.controllers.length, count);
    assert.equal(f.context.runtimeHostController, current); assert.equal(f.context.productHostController, product);
    assert.equal(f.context.runtimeStartupStatus.phase, 'ready');
    assert.ok(oldControllers.every(item => item.disposed));
    assert.ok(oldManagers.every(item => item.closed === 1));
    assert.ok(oldBrowserEndpoints.every(item => item.closed === 1));
  });
}

test('shutdown blocks new initialization and late automation callbacks', async () => {
  const f = fixture(); f.gates.refresh = deferred();
  await f.context.ensureRuntimeHostReady();
  f.context.runtimeServicesStopping = true;
  await f.context.disposeRuntimeServices(); f.gates.refresh.resolve(); await flush();
  await assert.rejects(f.context.ensureRuntimeHostReady(), /shutting down/);
  await f.context.startRuntimeServices(true);
  assert.equal(f.controllers.length, 1); assert.equal(f.calls.length, 0);
  assert.equal(f.products[0].refreshSignal.aborted, true);
  assert.equal(f.warnings.length, 0, 'expected cancellation must not appear as automation startup failure');
});

test('desktop quit rejects late Product Host commands as protocol failures and waits for cleanup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  await f.context.startRuntimeServices();
  const [product] = f.products;
  const protocol = 'cardbush.product_host_ipc.v1';
  const read = { protocol, kind: 'models.get' };
  assert.equal(await f.invoke('cardbush-product-host:command', read), read);
  const drain = deferred(); let shutdowns = 0;
  product.shutdown = () => { shutdowns++; return drain.promise; };
  const pending = f.invoke('cardbush-product-host:command', { protocol, kind: 'mcp.get' });
  f.context.requestAppQuit();
  f.context.requestAppQuit();
  const late = f.invoke('cardbush-product-host:command', { protocol, kind: 'maintenance.clear_cache' });
  try {
    for (const response of await Promise.all([pending, late])) {
      assert.equal(response.protocol, protocol);
      assert.equal(response.ok, false);
      assert.equal(response.error.code, 'runtime_shutting_down');
    }
    assert.deepEqual(product.commands.map(command => command.kind), ['apps.get', 'models.get']);
    assert.equal(shutdowns, 1);
    t.mock.timers.tick(1_200);
    assert.deepEqual(f.quitEvents, ['waiting']);
  } finally { drain.resolve(); await f.context.hostShutdownPromise; }
  assert.deepEqual(f.quitEvents, ['waiting', 'exited']);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.warnings, []);
});

test('quit cancels Product Host requests waiting for the initial Runtime boot', async () => {
  const f = fixture(); f.gates.worker = deferred();
  const pending = f.invoke('cardbush-product-host:command', { protocol: 'cardbush.product_host_ipc.v1', kind: 'models.get' });
  await flush();
  assert.equal(f.controllers.length, 1);
  f.context.app.quit();
  const result = await pending;
  await f.context.hostShutdownPromise;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'runtime_shutting_down');
  assert.equal(f.controllers[0].disposed, true);
  assert.ok(f.products.every(product => !product.commands.some(command => command.kind === 'models.get')));
  assert.ok(f.statuses.every(status => status.phase === 'initializing'));
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.warnings, []);
  assert.deepEqual(f.quitEvents, ['waiting', 'exited']);
});

test('automation returns a shutdown receipt for late reads and refuses late writes', async () => {
  const f = fixture();
  const desktop = f.renderer.cardbushDesktop;
  const result = await desktop.automationCommand({ action: 'list' });
  const [command] = f.calls.filter(item => item.command.kind === 'runtime.automation');
  assert.equal(result, command.operationId);

  const drain = deferred();
  f.products[0].shutdown = () => drain.promise;
  f.context.app.quit();
  try {
    const receipt = await f.invoke('automation:command', { action: 'list' });
    assert.equal(receipt.ok, false);
    assert.equal(receipt.error.code, 'runtime_shutting_down');
    await assert.rejects(desktop.automationCommand({ action: 'mark_read', id: 'fixture', runIds: ['run'] }), {
      code: 'runtime_shutting_down', message: 'CardBush Runtime is shutting down.',
    });
    assert.equal(f.calls.filter(item => item.command.kind === 'runtime.automation').length, 1);
    assert.deepEqual(f.quitEvents, ['waiting']);
  } finally { drain.resolve(); await f.context.hostShutdownPromise; }
  assert.deepEqual(f.quitEvents, ['waiting', 'exited']);
});

test('quit cancels an automation read waiting for initial boot without dispatching it', async () => {
  const f = fixture(); f.gates.worker = deferred();
  const pending = f.invoke('automation:command', { action: 'list' });
  // Observe the outcome before releasing the worker so a rejection fails the test.
  const outcome = pending.then(value => value, error => error);
  await flush();
  assert.equal(f.controllers.length, 1);
  f.context.app.quit();
  const receipt = await outcome;
  await f.context.hostShutdownPromise;
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error.code, 'runtime_shutting_down');
  assert.equal(f.controllers[0].disposed, true);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.quitEvents, ['waiting', 'exited']);
});

test('automation initialization starts only after all startup steps finish', async () => {
  const f = fixture(); f.gates.apps = deferred();
  const boot = f.context.startRuntimeServices(); await flush(); await flush();
  assert.equal(f.products.length, 1);
  f.catalogSubscriptions[0].changed('changed');
  assert.equal(f.products[0].refreshCount ?? 0, 0, 'catalog initialization must not compete with boot or its deadline');
  f.gates.apps.resolve(); await boot; await flush();
  f.catalogSubscriptions[0].changed('initial');
  assert.equal(f.products[0].refreshCount, 1);
  assert.equal(f.calls.filter(item => item.command.kind === 'runtime.automation_start').length, 1);
});

test('stopped or replaced automation initialization is cancelled without stale warnings', async () => {
  for (const mode of ['quit', 'retry']) {
    const f = fixture(); const oldRefresh = deferred(); f.gates.refresh = oldRefresh;
    await f.context.ensureRuntimeHostReady(); const old = f.products[0];
    if (mode === 'quit') { f.context.isQuitting = true; await f.context.disposeRuntimeServices(); }
    else { delete f.gates.refresh; await f.invoke('app:retry-runtime'); }
    oldRefresh.reject(Error('Runtime Utility Process was stopped.')); await flush(); await flush();
    assert.equal(old.refreshSignal.aborted, true);
    assert.equal(f.warnings.length, 0, 'a retired initialization must not report its cancellation as a new failure');
    assert.equal(f.calls.filter(item => item.command.kind === 'runtime.automation_start').length, mode === 'retry' ? 1 : 0);
  }
});

test('a current automation initialization failure remains visible', async () => {
  const f = fixture(); f.gates.refresh = deferred();
  await f.context.ensureRuntimeHostReady();
  f.gates.refresh.reject(Error('actual catalog failure')); await flush();
  assert.equal(f.warnings.length, 1); assert.match(f.warnings[0][1].message, /actual catalog failure/);
});

test('Webhook discovery starts independently before, during and after a failed Runtime boot', async () => {
  const f = fixture(); f.gates.worker = deferred();
  const first = await f.invoke('webhooks:command', { action: 'read', sessionId: 'existing' });
  assert.equal(first.listening, true); assert.equal(f.controllers.length, 0, 'reading services cannot launch Runtime');
  const boot = f.context.startRuntimeServices(); await flush();
  assert.equal((await f.invoke('webhooks:command', { action: 'read', sessionId: 'existing' })).listening, true);
  f.gates.worker.reject(Error('worker unavailable')); await boot;
  assert.equal(f.context.runtimeStartupStatus.phase, 'error');
  assert.equal((await f.invoke('webhooks:command', { action: 'read', sessionId: 'existing' })).listening, true);
  assert.equal(f.context.webhookHosts.length, 1, 'late Bot registration keeps using the original HTTP host');
  assert.equal(f.products[0].refreshCount ?? 0, 0, 'failed boot never starts automation initialization');
});

test('desktop Webhook model preparation waits for the active Product Host and preserves the message source', async () => {
  const f = fixture(); f.gates.worker = deferred();
  await f.invoke('webhooks:command', { action: 'read', sessionId: 'existing' });
  const parent = { model: 'old-model', providerBinding: { bindingId: 'chosen', revision: 'old-revision' },
    metadata: { uiLanguage: 'zh', botSourceRef: 'webhook:original' }, permissionMode: 'ask_for_approval' };
  const prepared = f.context.webhookHosts[0].runtime.prepareParent(parent, new AbortController().signal);
  await flush(); assert.equal(f.products[0]?.resolutions, undefined);
  f.gates.worker.resolve(); const result = await prepared;
  assert.equal(result.providerBinding.revision, 'current-revision');
  assert.equal(result.metadata.botSourceRef, 'webhook:original'); assert.equal(result.permissionMode, 'ask_for_approval');
  assert.equal(parent.providerBinding.revision, 'old-revision');
  assert.equal(f.products[0].resolutions[0].id, 'chosen'); assert.equal(f.products[0].resolutions[0].language, 'zh');
});

test('cleanup failure cannot hide the original startup failure', async () => {
  const f = fixture(); f.gates.worker = deferred();
  const failed = assert.rejects(f.context.ensureRuntimeHostReady(), /original worker failure/);
  await flush();
  f.managers[0].close = async () => { throw Error('secondary cleanup failure'); };
  f.gates.worker.reject(Error('original worker failure')); await failed;
  assert.equal(f.context.runtimeStartupStatus.error, 'original worker failure');
  assert.equal(f.products[0].maintenanceStops, 1, 'a failed boot disposes the retired diagnostic timer');
  assert.equal(f.browserEndpoints[0].closed, 1, 'a failed management close cannot leave the browser bridge open');
  assert.ok(f.warnings.some(entry => entry[1] === 'MCP management bridge'));
});

test('desktop shutdown settles failed resources and releases shared networking last', async () => {
  const f = fixture();
  await f.context.startRuntimeServices();
  const product = deferred(), connections = deferred(), order = [];
  let assetDisposals = 0;
  f.products[0].shutdown = () => { order.push('product'); return product.promise; };
  f.managers[0].close = () => { throw Error('management close failed'); };
  Object.assign(f.context, {
    closeHostProcesses: async () => { throw Error('process close failed'); },
    disposeCapabilityCatalogWatcher: () => { throw Error('watcher close failed'); },
    localModelAccessBroker: undefined, modelPreviewService: undefined,
    assetCatalog: { dispose: () => { assetDisposals++; } },
    openAiAccountPromise: undefined, siwcAccountsPromise: undefined,
    agentConnectionsPromise: Promise.resolve({ close: () => { order.push('agent'); return connections.promise; } }),
    sshConnectionsPromise: Promise.resolve({ close: () => { order.push('ssh'); } }),
    pluginNetworkPromise: Promise.resolve({ close: () => { order.push('plugins'); } }),
  });
  const stopped = f.context.shutdownDesktopHosts();
  await flush();
  assert.equal(f.context.runtimeServicesStopping, true);
  assert.deepEqual(order, ['product']);
  assert.equal(f.browserEndpoints[0].closed, 0, 'the Product Host still owns its dependencies');
  product.reject(Error('product shutdown failed'));
  await flush();
  assert.deepEqual(order, ['product', 'agent']);
  assert.equal(f.browserEndpoints[0].closed, 1, 'the browser bridge closes despite a failed management bridge');
  connections.resolve();
  await stopped;
  assert.deepEqual(order, ['product', 'agent', 'ssh', 'plugins']);
  assert.equal(assetDisposals, 1, 'desktop asset previews close once even when other resources fail');
  assert.deepEqual(f.warnings.map(entry => entry[1]).sort(), ['MCP management bridge', 'capability catalogue', 'host processes', 'product host']);
});

test('retired catalog watchers cannot refresh or notify the replacement Runtime', async () => {
  const f = fixture();
  await f.context.startRuntimeServices(); await flush();
  const [old] = f.catalogSubscriptions;
  const refreshing = f.gates.refresh = deferred();
  old.changed();
  assert.deepEqual(f.windowEvents, ['capabilities:changed']);
  const oldSignal = f.products[0].refreshSignal;
  delete f.gates.refresh;
  await f.invoke('app:retry-runtime');
  assert.equal(old.disposed, true);
  assert.equal(oldSignal.aborted, true);
  refreshing.reject(Error('retired refresh'));
  old.changed();
  await flush();
  assert.deepEqual(f.windowEvents, ['capabilities:changed']);
  assert.deepEqual(f.warnings, []);
  f.catalogSubscriptions[1].changed();
  await flush();
  assert.equal(f.windowEvents.length, 3, 'the active watcher still publishes start and completion');
});

test('packaged smoke consumes the startup receipt once and verifies only the required published tools', async () => {
  const f = fixture();
  f.context.packagedSmokeMode = true;
  f.gates.apps = deferred();
  const boot = f.context.startRuntimeServices();
  await flush(); await flush();
  const product = f.products[0], submitted = deferred(), published = deferred();
  const calls = [];
  product.refreshMcp = (_remove, _update, signal, source) => {
    calls.push(source);
    return submitted.promise;
  };
  product.waitForMcpServer = (id, signal) => {
    assert.equal(signal.aborted, false);
    calls.push(id);
    return published.promise;
  };
  f.gates.apps.resolve(); await boot;
  const report = {};
  const check = f.context.verifyPackagedCatalog(product, report);
  await flush();
  assert.deepEqual(calls, ['startup']);
  submitted.resolve({ applicationState: 'pending' });
  await flush();
  assert.equal(report.pluginConfigurationSubmitted, true);
  assert.equal(report.pluginCatalogReady, undefined);
  published.resolve({ applicationState: 'pending', pendingServerIds: ['other'],
    servers: [{ id: 'cardbush_management', health: 'ready', tools: [{ remoteName: 'reconnect_mcp_server' }] }] });
  await check;
  assert.deepEqual(calls, ['startup', 'cardbush_management']);
  assert.equal(report.pluginPendingServers, 1);
  assert.equal(report.pluginServerReady, true);
  assert.equal(report.pluginCatalogReady, true);
});

test('smoke rejects stale management tools, failed submissions and missing tools without retrying', async () => {
  const f = fixture(), id = 'cardbush_management';
  const ready = { id, health: 'ready', tools: [{ remoteName: 'reconnect_mcp_server' }] };
  let reads = 0;
  for (const snapshot of [{ servers: [ready], pendingServerIds: [id] }, { servers: [{ ...ready, tools: [] }] },
    { servers: [{ ...ready, updateState: 'connecting' }] }, { applicationState: 'failed', servers: [ready] }]) {
    f.context.packagedCatalogSubmission = Promise.resolve({ applicationState: 'pending' });
    const report = {};
    await assert.rejects(f.context.verifyPackagedCatalog({ waitForMcpServer: async () => { reads++; return snapshot; } }, report),
      /management tools are unavailable/);
    assert.equal(report.pluginCatalogReady, undefined);
  }
  f.context.packagedCatalogSubmission = Promise.resolve({ applicationState: 'failed' });
  await assert.rejects(f.context.verifyPackagedCatalog({}, {}), /configuration failed/);
  assert.equal(reads, 4);
});

test('smoke deadline cancels its target observer and shutdown retires the watcher before plugin disposal', async () => {
  const f = fixture();
  await f.context.startRuntimeServices(); await flush();
  const product = f.products[0], pending = deferred();
  f.context.packagedCatalogSubmission = Promise.resolve({ applicationState: 'pending' });
  let observer;
  product.waitForMcpServer = (_id, signal) => { observer = signal; return pending.promise; };
  const timer = f.context.setTimeout;
  f.context.setTimeout = (callback, ms) => timer(callback, ms === 15_000 ? 10 : ms);
  const report = {};
  await assert.rejects(f.context.verifyPackagedCatalog(product, report), /catalog refresh timed out/);
  assert.equal(observer.aborted, true);
  pending.resolve({ servers: [] }); await flush();
  assert.equal(report.pluginCatalogReady, undefined);
  f.gates.refresh = deferred();
  f.catalogSubscriptions[0].changed();
  product.shutdown = async () => {
    assert.equal(product.refreshSignal.aborted, true);
    assert.equal(f.catalogSubscriptions[0].disposed, true);
    throw Error('actual shutdown failure');
  };
  await assert.rejects(f.context.shutdownDesktopHosts(true), /actual shutdown failure/);
  f.gates.refresh.resolve(); await flush();
  assert.equal(f.warnings.length, 1);
});
