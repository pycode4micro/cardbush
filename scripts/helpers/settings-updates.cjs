const assert = require('node:assert/strict');

module.exports = async ({ run, until, goTo, edit, tap }) => {
  // Simulate frequent unrelated app-shell updates, without a live session or network.
  await run(`
    const listeners = new Set();
    let revision = 0, commits = 0, modelReads = 0, skillReads = 0;
    const host = {
      ...views.localSettingsHost,
      fetchCardbushAppsConfiguration: async () => ({ revision: 1, plugins: [] }),
      fetchMcpConnectionOverview: async () => ({ servers: [], snapshot: null }),
    };
    settingsProps.onReloadSkills = async () => { skillReads++; return settingsProps.skills; };
    const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
    const snapshot = () => revision;
    function UpdatingShell() {
      const current = React.useSyncExternalStore(subscribe, snapshot);
      React.useLayoutEffect(() => { commits++; }, [current]);
      return h(views.SettingsHostContext.Provider, { value: host }, h(SettingsLayout));
    }
    window.burst = async count => {
      const before = commits;
      for (let i = 0; i < count; i++) {
        revision++;
        listeners.forEach(listener => listener());
        await Promise.resolve();
      }
      return commits - before === count;
    };
    settingsProps.settings.managedModelConfigs[0] = {
      ...fixtureModel, get modelName() { modelReads++; return fixtureModel.modelName; },
    };
    settingsProps.initialSection = 'models';
    window.renderSettings = () => reactRoot.render(h(UpdatingShell));
    renderSettings();
  `);
  await until("document.querySelectorAll('.model-row').length === 2 && listeners.size === 1");
  const toggle = async active => {
    await run(`setSettingsActive(${active})`);
    await until(`settingsSidebarState.active === ${active}`);
  };
  const stress = async () => {
    assert.equal(await run('burst(130)'), true, 'the shell must commit the entire burst');
    assert.deepEqual(await run('failures'), []);
  };

  // At the nested-update boundary, reactivating the retained view used to throw
  // React #185 from the model panel's prop-to-state effect.
  await toggle(false);
  assert.equal(await run(`(async () => {
    const complete = await burst(50);
    settingsProps.initialSection = 'connections';
    setSettingsActive(true);
    return complete;
  })()`), true);
  await until("failures.length || (settingsSidebarState.active && !!document.querySelector('.model-settings-stack'))");
  assert.deepEqual(await run('failures'), []);
  await stress();
  await tap('.model-row-edit');
  await until("!!document.querySelector('dialog[open] .model-name-row input')");
  await edit('.model-name-row input', 'unsaved-model');
  await stress();
  assert.equal(await run("document.querySelector('.model-name-row input').value"), 'unsaved-model');
  await run("document.querySelector('dialog').dispatchEvent(new Event('cancel', { cancelable: true })); void 0");
  await until("!document.querySelector('dialog')");

  await goTo('proxy');
  const reads = await run('modelReads');
  assert.ok(reads > 0, 'the model list was rendered before collapsing');
  await stress();
  await toggle(false);
  await stress();
  assert.equal(await run('modelReads'), reads, 'collapsed and inactive panels skip unchanged model rows');
  await run(`
    settingsProps.settings = { ...settingsProps.settings, managedModelConfigs: [
      fixtureModel, { ...fixtureModel, id: 'updated', modelName: 'updated-model' },
    ] };
    settingsProps.defaultModelId = 'updated';
    renderSettings();
  `);
  await toggle(true);
  await goTo('models');
  await until("document.querySelector('.current-badge')?.closest('.model-row').querySelector('strong').textContent === 'updated-model'");
  await run("settingsProps.defaultModelId = 'fixture'; renderSettings()");
  await until("document.querySelector('.current-badge')?.closest('.model-row').querySelector('strong').textContent === fixtureModel.modelName");
  for (const language of ['en', 'zh']) {
    await run(`settingsProps.language = '${language}'; renderSettings()`);
    await until("document.querySelector('.model-row-edit')?.getAttribute('aria-label') === views.uiText(settingsProps.language)('conversationStyleSettings.edit') + fixtureModel.modelName");
  }
  for (const section of ['general', 'appearance', 'profile', 'usage', 'runtime', 'mcp']) {
    await goTo(section);
    if (section === 'mcp') await until('skillReads > 0');
    await stress();
    await toggle(false);
    await stress();
    await toggle(true);
  }
  assert.equal(await run('skillReads'), 1, 'unrelated shell updates must not reload the skill list');
  console.log('Settings update bursts passed with retained panels, drafts and live model changes.');
};
