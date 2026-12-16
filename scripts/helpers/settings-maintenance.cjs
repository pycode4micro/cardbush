const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async ({ run, until, window: win, root, click }) => {
  const checkMaintenanceLayout = async (preview) => {
    await run("document.querySelector('.maintenance-action-list').scrollIntoView({ block: 'center', behavior: 'instant' })");
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const layout = await run(`(() => {
      const rows = [...document.querySelectorAll('.maintenance-action-row')];
      const box = el => el.getBoundingClientRect();
      const center = el => box(el).top + box(el).height / 2;
      const cache = rows.at(-1);
      const option = cache.querySelector('label');
      const button = cache.querySelector('button');
      const list = box(document.querySelector('.maintenance-action-list'));
      const heading = box(cache.closest('.settings-card').querySelector('.settings-card-header'));
      return {
        clip: { x: Math.floor(list.left) - 12, y: Math.floor(heading.top) - 12,
          width: Math.ceil(list.width) + 24, height: Math.ceil(list.bottom - heading.top) + 24 },
        icons: rows.map(row => row.querySelector(':scope > svg').getAttribute('class')),
        named: rows.every(row => row.querySelector('button').getAttribute('aria-label') === row.querySelector('strong').textContent),
        fits: rows.every(row => row.scrollWidth <= row.clientWidth + 1),
        aligned: rows.every(row => {
          const text = row.querySelector(':scope > span');
          return Math.abs(center(row.querySelector(':scope > svg')) - center(text)) <= 1 &&
            Math.abs(center(row.querySelector('button')) - center(text)) <= 1;
        }),
        separate: box(option).top > box(button).bottom,
        left: box(option.querySelector('strong')).left - box(cache.querySelector('strong')).left,
        right: box(option.querySelector('input')).right - box(button).right,
      };
    })()`);
    assert.match(layout.icons[0], /lucide-messages-square/);
    assert.match(layout.icons[1], /lucide-file-clock/);
    assert.match(layout.icons[2], /lucide-database/);
    assert.ok(layout.named && layout.fits && layout.aligned && layout.separate, JSON.stringify(layout));
    assert.ok(Math.abs(layout.left) <= 1 && Math.abs(layout.right) <= 1, JSON.stringify(layout));
    fs.writeFileSync(path.join(root, 'tmp', preview), (await win.webContents.capturePage(layout.clip)).toPNG());
  };
  await run(`
    window.maintenanceCommands = []; window.maintenanceReloads = []; window.maintenanceConfirmations = [];
    window.allowMaintenance = false;
    window.confirm = text => { maintenanceConfirmations.push(text); return allowMaintenance; };
    window.legacyReset = {
      protocol: 'cardbush.runtime_asset_reset.v1', restartRequired: true, changed: true,
      selectedCategories: ['agent_profiles', 'teams'],
      categories: { teams: { restoredFileCount: 1 }, agent_profiles: { restoredFileCount: 1 } },
    };
    localStorage.setItem('cardbush_pending_runtime_asset_reset', JSON.stringify(legacyReset));
    cardbushDesktop.productHostCommand = async command => {
      maintenanceCommands.push(command);
      const categories = {
        prompts: { source_path: 'bundled/prompts', target_path: 'compiled/prompts' },
        skills: { source_path: 'bundled/skills', target_path: 'fixture/skills' },
        teams: { source_path: 'legacy/team', target_path: 'legacy/team' },
        agent_profiles: { source_path: 'legacy/profiles', target_path: 'legacy/profiles' },
      };
      const base = { protocol: 'cardbush.runtime_asset_reset.v1', categories };
      if (command.kind === 'maintenance.runtime_assets.plan') return { protocol: command.protocol, ok: true, value: base };
      if (command.kind === 'maintenance.runtime_assets.reset') return { protocol: command.protocol, ok: true,
        value: { ...base, selected_categories: [...command.categories, 'teams', 'agent_profiles'], changed: true, restart_required: false } };
      if (command.kind === 'maintenance.clear_cache') return { protocol: command.protocol, ok: true,
        value: { target: 'application-cache', cleared: true, counts: { files: 2 }, errors: ['fixture: one locked cache file'] } };
      if (command.kind === 'maintenance.storage_inventory') return { protocol: command.protocol, ok: true,
        value: { rows: [{ category: 'registeredAgents', policy: 'definition', usage: { files: 7, bytes: 5120 } }] } };
      throw Error('Unexpected maintenance command: ' + command.kind);
    };
    settingsProps.backendCapabilities = { ...settingsProps.backendCapabilities, maintenanceRuntimeAssetsReset: true,
      maintenanceLogsCacheClear: true, maintenanceConversationHistoryClear: true,
      runtimeAssetResetProtocol: 'cardbush.runtime_asset_reset.v1', runtimeAssetResetCategories: ['prompts', 'skills', 'agent_profiles', 'teams'], subagents: false };
    settingsProps.onRuntimeAssetsReloaded = async categories => { maintenanceReloads.push(categories); };
    renderSettings();
  `);
  await click('数据与维护');
  await until("document.querySelectorAll('.runtime-asset-category-grid input').length === 2 && !document.querySelector('.runtime-asset-reset-actions button').disabled");
  await run("document.querySelector('.runtime-asset-reset-panel').closest('details').open = true");
  await until("!!document.querySelector('.runtime-asset-paths')");
  await run("document.querySelector('.runtime-asset-paths').open = true");
  assert.deepEqual(await run("Array.from(document.querySelectorAll('.runtime-asset-category-grid strong')).map(node => node.textContent)"), ['Prompts', 'Skills']);
  assert.doesNotMatch(await run('document.body.innerText'), /\bTeams\b|Agent Profiles|legacy\/team|legacy\/profiles/);
  assert.equal(await run("!!document.querySelector('.runtime-asset-restart-required')"), false, 'Plugin-only cached reset results must not block bundled maintenance.');
  const widths = await run("Array.from(document.querySelectorAll('.runtime-asset-category-grid label')).map(node => { const box = node.getBoundingClientRect(); return { width: box.width, top: box.top }; })");
  assert.ok(Math.abs(widths[0].width - widths[1].width) <= 1);
  assert.equal(widths[0].top, widths[1].top);
  await run("document.querySelector('.runtime-asset-reset-actions button').click()");
  assert.equal(await run("maintenanceCommands.filter(command => command.kind.endsWith('.reset')).length"), 0);
  assert.equal(await run('maintenanceConfirmations.length'), 1);
  await run("allowMaintenance = true; document.querySelector('.runtime-asset-reset-actions button').click()");
  await until("maintenanceReloads.length === 1 && !document.querySelector('.runtime-asset-reset-actions button').disabled");
  assert.deepEqual(await run("maintenanceCommands.filter(command => command.kind.endsWith('.reset')).map(command => command.categories)"), [['prompts', 'skills']]);
  assert.deepEqual(await run('maintenanceReloads'), [['prompts', 'skills']]);
  assert.doesNotMatch(await run('document.body.innerText'), /\bTeams\b|Agent Profiles/);
  assert.match(await run('document.body.innerText'), /清理应用缓存/);
  await run("Array.from(document.querySelectorAll('summary')).find(node => node.textContent === '存储清单').click()");
  await until("document.querySelector('.storage-inventory-list strong')?.textContent === views.uiText('zh')('storage.category.registeredAgents')");
  await run(`
    const maintenanceRow = title => Array.from(document.querySelectorAll('.maintenance-action-row'))
      .find(row => row.querySelector('strong')?.textContent === title);
    window.cacheRow = () => maintenanceRow('清理应用缓存');
    window.historyRow = () => maintenanceRow('清空对话历史');
    settingsProps.runtimeBusy = true;
    renderSettings();
  `);
  await until("historyRow().querySelector('button').disabled");
  assert.match(await run('document.body.innerText'), /当前任务结束后可清空对话历史/);
  assert.equal(await run("cacheRow().querySelector('button').disabled"), false);
  assert.equal(await run("cacheRow().querySelector('input').disabled"), false);
  await run("historyRow().querySelector('button').click()");
  assert.equal(await run("maintenanceCommands.filter(command => command.kind === 'maintenance.clear_conversations').length"), 0);
  assert.equal(await run("cacheRow().querySelector('input').checked"), false);
  await run("cacheRow().querySelector('button').click()");
  await until("document.body.innerText.includes('fixture: one locked cache file')");
  assert.deepEqual(await run("maintenanceCommands.filter(command => command.kind === 'maintenance.clear_cache')"), [{ protocol: 'cardbush.product_host_ipc.v1', kind: 'maintenance.clear_cache' }]);
  assert.match(await run('maintenanceConfirmations.at(-1)'), /保留.*登录状态/);
  await until("maintenanceCommands.filter(command => command.kind === 'maintenance.storage_inventory').length === 2");
  await run("allowMaintenance = false; cacheRow().querySelector('input').click()");
  assert.equal(await run("cacheRow().querySelector('input').checked"), true);
  await run("cacheRow().querySelector('button').click()");
  assert.equal(await run("maintenanceCommands.filter(command => command.kind === 'maintenance.clear_cache').length"), 1);
  assert.match(await run('maintenanceConfirmations.at(-1)'), /Cookie.*重新登录/);
  await run("allowMaintenance = true; cacheRow().querySelector('button').click()");
  await until("maintenanceCommands.filter(command => command.kind === 'maintenance.clear_cache').length === 2 && !cacheRow().querySelector('button').disabled");
  assert.equal(await run("maintenanceCommands.filter(command => command.kind === 'maintenance.clear_cache').at(-1).clearBrowserCookies"), true);
  assert.equal(await run("cacheRow().querySelector('input').checked"), false);
  assert.equal(await run("historyRow().querySelector('button').disabled"), true);
  await run("settingsProps.runtimeBusy = false; renderSettings()");
  await until("!historyRow().querySelector('button').disabled");
  await checkMaintenanceLayout('settings-local-data-zh.png');
  fs.writeFileSync(path.join(root, 'tmp/settings-maintenance-dark.png'), (await win.webContents.capturePage()).toPNG());

  await run("document.querySelector('.runtime-asset-category-grid input').click()");
  assert.deepEqual(await run("Array.from(document.querySelectorAll('.runtime-asset-category-grid input')).map(node => node.checked)"), [false, true]);
  await click('个性化');
  await until("!document.querySelector('.runtime-asset-reset-panel')");
  await run("localStorage.setItem('cardbush_pending_runtime_asset_reset', JSON.stringify({ ...legacyReset, selectedCategories: ['skills', 'teams'], categories: { ...legacyReset.categories, skills: { restoredFileCount: 2 } } }))");
  await click('数据与维护');
  await until("!!document.querySelector('.runtime-asset-restart-required')");
  assert.deepEqual(await run("Array.from(document.querySelectorAll('.runtime-asset-reset-result b')).map(node => node.textContent)"), ['Skills']);
  assert.doesNotMatch(await run('document.body.innerText'), /\bTeams\b|Agent Profiles/);

  await run("settingsProps.language = 'en'; settingsTheme = 'bright'; renderSettings()");
  win.setContentSize(760, 850);
  await until("document.body.innerText.includes('Restore bundled runtime assets')");
  const sidebarOpen = await run('!settingsSidebarState.collapsed');
  if (sidebarOpen) await run("document.querySelector('.window-sidebar-toggle').click()");
  await until("settingsSidebarState.collapsed");
  assert.match(await run('document.body.innerText'), /Also clear browser cookies/);
  await run("Array.from(document.querySelectorAll('summary')).find(node => node.textContent === 'Storage inventory').parentElement.open = true");
  await until("document.querySelector('.storage-inventory-list strong')?.textContent === views.uiText('en')('storage.category.registeredAgents')");
  assert.equal(await run("document.querySelector('.storage-inventory-list').scrollWidth <= document.querySelector('.storage-inventory-list').clientWidth + 1"), true);
  await run("document.querySelector('.runtime-asset-reset-panel').closest('details').open = true");
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.doesNotMatch(await run("document.querySelector('.runtime-asset-reset-panel').innerText"), /\bTeams\b|Agent Profiles/);
  assert.equal(await run("document.querySelector('.runtime-asset-category-grid').scrollWidth <= document.querySelector('.runtime-asset-category-grid').clientWidth + 1"), true);
  win.setContentSize(540, 850);
  await until("innerWidth === 540");
  await checkMaintenanceLayout('settings-local-data-en.png');
  fs.writeFileSync(path.join(root, 'tmp/settings-maintenance-light-narrow.png'), (await win.webContents.capturePage()).toPNG());
  win.setContentSize(1200, 850);
  if (sidebarOpen) await run("document.querySelector('.window-sidebar-toggle').click()");
  console.log('Settings maintenance passed: bundled categories only, legacy plan/cache filtering, isolated selection, confirmed reset and responsive bilingual UI.');
};
