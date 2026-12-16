const assert = require('node:assert/strict');

module.exports = async ({ run, until, pause }) => {
  await run(`
    // The data: fixture is not a secure context; supply the native implementation.
    window.workspaceRandomUUID=crypto.randomUUID; crypto.randomUUID=require('node:crypto').randomUUID;
    window.workspaceConfirm=window.confirm; window.confirm=()=>{throw Error('Multipage must not ask for confirmation');};
    localStorage.setItem('cardbush.inspector_width','560');
    function WorkspaceFixture(){
      const [section,setSection]=React.useState('automations'),[sidebarCollapsed,setSidebarCollapsed]=React.useState(false);
      const [inspectorOpen,setInspectorOpen]=React.useState(true),[inspectorTabs,setTabs]=React.useState([]);
      const openInspectorTab=React.useCallback(tab=>setTabs(current=>[...current,tab]),[]);
      const workspace=views.useInspectorWorkspace({language:'zh',windowMaximized:false,compactLayout:false,
        section,setSection,sidebarCollapsed,sidebarWidth:280,setSidebarCollapsed,inspectorOpen,setInspectorOpen,
        inspectorTabs,activeInspectorTab:inspectorTabs[0]||null,openInspectorTab});
      window.workspaceFixture={...workspace,section,setSection,sidebarCollapsed,inspectorOpen,setInspectorOpen,inspectorTabs,setTabs};
      return h('div',null,'Workspace lifecycle');
    }
    renderView(h(WorkspaceFixture));
  `);
  try {
    await until('!!window.workspaceFixture','workspace hook mounted');
    const failure = await run('try { workspaceFixture.toggleMultiPage(); null } catch (error) { error.stack }');
    assert.equal(failure, null);
    await until('workspaceFixture.inspectorTabs.length===2 && !!workspaceFixture.inspectorLayout','two panes created');
    assert.equal(await run('workspaceFixture.sidebarCollapsed'),true);
    await run('workspaceFixture.enterInspectorCover()'); await pause();
    await run("workspaceFixture.setQuickInputOpen(true);workspaceFixture.setSection('chat')"); await pause();
    await run("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))"); await pause();
    assert.equal(await run('workspaceFixture.quickInputOpen'),false);
    assert.equal(await run('workspaceFixture.inspectorCover'),true,'first Escape closes only quick input');
    await run("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))"); await pause();
    assert.equal(await run('workspaceFixture.section'),'automations','cover returns to the prior section');
    assert.equal(await run('workspaceFixture.inspectorCover'),false);
    await run('workspaceFixture.setTabs(current=>current.slice(0,1))');
    await until('workspaceFixture.inspectorLayout===null','one remaining page leaves multipage');
    assert.equal(await run('workspaceFixture.inspectorWidth'),560,'saved width restored');
    assert.equal(await run('workspaceFixture.sidebarCollapsed'),false,'saved sidebar restored');
    await run('workspaceFixture.enterInspectorCover()'); await pause();
    await run("workspaceFixture.setQuickInputOpen(true);workspaceFixture.setSection('chat')"); await pause();
    await run('workspaceFixture.revealConversation()'); await pause();
    assert.equal(await run('workspaceFixture.section'),'chat','expanding quick input keeps its current conversation instead of the old feature page');
    assert.equal(await run('workspaceFixture.inspectorCover || workspaceFixture.quickInputOpen'),false);
    await run('workspaceFixture.enterInspectorCover()'); await pause();
    await run('window.originalWorkspaceTabs=workspaceFixture.inspectorTabs;void 0');
    for (const kind of ['subagent','conversation','shadow']) {
      await run('workspaceFixture.setQuickInputOpen(true)');
      await until('workspaceFixture.quickInputOpen','parent input on resource');
      await run(`workspaceFixture.setTabs([{id:'own',kind:'${kind}'}])`);
      await until('!workspaceFixture.canOpenQuickInput && !workspaceFixture.quickInputOpen',kind+' only uses its own composer');
      await run('workspaceFixture.setTabs(originalWorkspaceTabs)');
      await until('workspaceFixture.canOpenQuickInput','resource menu restored');
      assert.equal(await run('workspaceFixture.quickInputOpen'),false,'returning never reopens stale input');
    }
    await run('workspaceFixture.setInspectorOpen(false)');
    await until('!workspaceFixture.inspectorCover','closing inspector releases cover');
    await run('workspaceFixture.enterInspectorCover()');
    await until('workspaceFixture.inspectorCover && workspaceFixture.inspectorOpen','direct task opened');
    await run("workspaceFixture.setSection('assistant')");
    await until('workspaceFixture.section==="assistant"','current conversation changed');
    await run('workspaceFixture.inspectorViewAction.onClick()');
    await until('!workspaceFixture.inspectorCover','split leaves cover');
    assert.equal(await run('workspaceFixture.inspectorOpen && workspaceFixture.section==="assistant"'),true,
      'split preserves the current section and does not restore the old closed state');
    await run('workspaceFixture.setInspectorOpen(false)');
    await until('!workspaceFixture.inspectorOpen','inspector closed before a fresh task');
    await run('workspaceFixture.enterInspectorCover()');
    await until('workspaceFixture.inspectorCover','fresh task covered');
    await run("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))");
    await until('!workspaceFixture.inspectorCover && !workspaceFixture.inspectorOpen','Escape still restores the prior closed state');
    await run('renderView(null)'); await pause();
    assert.equal(await run('document.body.classList.contains("window-right-edge-resizing")'),false);
    console.log('Inspector workspace ownership passed: immediate pane creation without confirmation, Escape, section/sidebar/width restore and close cleanup.');
  } finally { await run('window.confirm=workspaceConfirm; crypto.randomUUID=workspaceRandomUUID; void 0'); }
};
