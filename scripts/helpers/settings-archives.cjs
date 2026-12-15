const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async ({ run, until, window: win, root, click, edit }) => {
  await run(`
    settingsProps.initialSection = 'cache';
    window.archiveRestores = [];
    window.sidebarOpenedConversations = [];
    window.sidebarProjectActions = [];
    settingsProps.onProjectAction = (action, project) => {
      sidebarProjectActions.push({action,id:project.id});
      if (action === 'archive') {
        settingsProps.projects = settingsProps.projects.map(item => item.id === project.id ? {...item,archived:true} : item);
        renderSettings();
      }
    };
    settingsProps.projects = [{ id:'archived-project', title:'归档项目', rootPath:'C:/fixture/project', archived:true }];
    settingsProps.conversations = [{ id:'old', title:'历史会话', preview:'', updatedAt:'2026-09-20T10:00:00Z' }];
    localStorage.setItem('cardbush_archived_conversation_ids', JSON.stringify(['old']));
    localStorage.setItem('cardbush_pinned_conversation_ids', JSON.stringify(['old']));
    window.trashRow = (sessionId,title,metadata = {}) => ({
      summary: { sessionId, revision:1, turnCount:1, firstUserText:'', preview:'', metadata:{...metadata,title},
        createdAt:'2026-09-19T10:00:00Z',updatedAt:'2026-09-19T10:00:00Z' },
      expiresAt: Date.now()+30*86400000, ticket:crypto.randomUUID()
    });
    window.trashRows = [
      trashRow('archive-a','误删会话'),
      trashRow('archive-b','项目里的会话',{projectId:'archived-project',projectDir:'C:/fixture/project'}),
      trashRow('archive-c','保留会话'),
      trashRow('discard','永久删除测试'),
    ];
    window.failRestore = false;
    cardbushDesktop.runtime = { command: async ({protocol,operationId,command}) => {
      if(command.kind !== 'runtime.session_trash') throw Error('Unexpected command '+command.kind);
      const {action,sessionId,ticket} = command.payload;
      if(action !== 'list') {
        if(failRestore) throw Error('fixture storage full');
        const row = trashRows.find(item=>item.summary.sessionId === sessionId && item.ticket === ticket);
        if(!row || !['restore','purge'].includes(action)) throw Error('invalid request');
        trashRows = trashRows.filter(item => item !== row);
        if(action==='restore') settingsProps.conversations = [...settingsProps.conversations,
          {id:sessionId,...row.summary.metadata,preview:'',updatedAt:row.summary.updatedAt}];
      }
      return {protocol,type:'command_response',operationId,ok:true,result:action==='list'?structuredClone(trashRows):{action,sessionId}};
    }};
    settingsProps.onConversationHistoryChanged = () => renderSettings();
    settingsProps.onRestoreProjects = ids => {
      archiveRestores.push(ids);
      settingsProps.projects = settingsProps.projects.map(item => ids.includes(item.id) ? { ...item, archived:false } : item);
      renderSettings();
    };
    renderSettings(); setSettingsActive(false);
  `);
  await until("!!document.querySelector('.conversation-row[data-conversation-id=old]')");
  assert.equal(await run("document.querySelectorAll('.conversation-pin,.conversation-archive').length"), 0);
  assert.deepEqual(await run('sidebarOpenedConversations'), []);
  await run('setSettingsActive(true)');
  await click('数据与维护');
  await until("document.querySelectorAll('.archive-manager-row').length === 4");
  assert.equal(await run("!!document.querySelector('[data-archive-id=discard] .trash-purge')"), true);
  await run("document.querySelector('[data-archive-id=discard] .trash-purge').click()");
  await until("!!document.querySelector('.confirm-action-dialog[open]')");
  await run("document.querySelector('.confirm-action-dialog .secondary-button').click()");
  await until("!document.querySelector('.confirm-action-dialog')");
  assert.equal(await run("trashRows.length"), 4);
  await run("document.querySelector('[data-archive-id=discard] .trash-purge').click()");
  await until("!!document.querySelector('.confirm-action-dialog[open]')");
  await run("document.querySelector('.confirm-action-dialog .danger').click()");
  await until("!document.querySelector('[data-archive-id=discard]')");
  assert.equal(await run("settingsProps.conversations.some(item=>item.id==='discard')"), false);
  await edit('.archive-manager-search input', '误删');
  await until("document.querySelectorAll('.archive-manager-row').length === 1");
  await run("document.querySelector('[data-archive-id=archive-a] button').click()");
  await until("document.querySelector('.archive-manager-empty')?.textContent.includes('没有匹配')");
  assert.equal(await run('trashRows.some(item=>item.summary.sessionId==="archive-a")'), false);
  assert.equal(await run("Array.from(document.querySelectorAll('.conversation-row')).some(row => row.textContent.includes('误删会话'))"), true, 'restoration immediately reaches the mounted sidebar');
  await edit('.archive-manager-search input', '');

  // Failed persistence must leave the item available and display a useful error.
  await run(`failRestore = true;
    document.querySelector('[data-archive-id=archive-c] button').click();`);
  await until("document.querySelector('.archive-manager [role=alert]')?.textContent.includes('storage full')");
  assert.equal(await run("!!document.querySelector('[data-archive-id=archive-c]')"), true);
  await run('failRestore = false; void 0');
  await run("document.querySelector('[data-archive-id=archive-b] button').click()");
  await until("!document.querySelector('[data-archive-id=archive-b]')");
  assert.deepEqual(await run('archiveRestores'), [['archived-project']], 'restoring a chat also makes its archived parent visible');
  assert.equal(await run('settingsProps.projects[0].archived'), false);
  assert.equal(await run('trashRows.some(item=>item.summary.sessionId==="archive-c")'), true, 'other deleted conversations remain in trash');

  await run('setSettingsActive(false)');
  await until("!!document.querySelector('.project-row .row-archive')");
  await run("document.querySelector('.project-row').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:40,clientY:300}))");
  await until("!!document.querySelector('.sidebar-context-menu')");
  assert.equal(await run("['在资源管理器中打开','重命名项目','移除'].every(label=>document.querySelector('.sidebar-context-menu').textContent.includes(label))"), true, 'project actions remain in the context menu');
  await run("document.querySelector('.project-row .row-archive').click()");
  await until("!document.querySelector('.project-row')");
  assert.deepEqual(await run('sidebarProjectActions'), [{action:'archive',id:'archived-project'}], 'direct project archive dispatches exactly once');
  assert.equal(await run("!!document.querySelector('.sidebar-context-menu,.sidebar-menu,.row-more')"), false, 'project archive closes menus and removes the old dots');
  await run("setSettingsActive(true)");
  await click('数据与维护');
  await until("document.querySelectorAll('.archive-manager-tabs button').length === 2");
  await run("document.querySelectorAll('.archive-manager-tabs button')[1].click()");
  await until("!!document.querySelector('[data-archive-id=archived-project]')");
  await run("document.querySelector('[data-archive-id=archived-project] button').click()");
  await until("document.querySelector('.archive-manager-empty')?.textContent.includes('暂无已归档项目')");
  assert.equal(await run('trashRows.length'), 1, 'project restoration preserves deleted chats');
  await run("document.querySelectorAll('.archive-manager-tabs button')[0].click()");

  // Unmount/remount settings and sidebar. Only Runtime trash data survives.
  await run('renderComposer()');
  await until("!document.querySelector('.archive-manager')");
  await run("settingsProps.initialSection = 'cache'; renderSettings()");
  await until("document.querySelectorAll('.archive-manager-row').length === 1");
  await edit('.archive-manager-search input', '保留');
  await click('恢复搜索结果');
  await until("document.querySelectorAll('.archive-manager-row').length === 0");
  assert.equal(await run('trashRows.length'), 0);
  await edit('.archive-manager-search input', '');
  assert.equal(await run("document.querySelector('.archive-manager-toolbar > button').disabled"), true);

  // Bound the list and restore all matching entries, including subsequent pages.
  await run("renderComposer()");
  await until("!document.querySelector('.archive-manager')");
  await run(`trashRows = Array.from({length:25}, (_,i) => trashRow('paged-'+i,'会话测试 '+i+'：很长的标题用于检查窄窗口布局'));
    renderSettings();`);
  await until("document.querySelectorAll('.archive-manager-row').length === 20");
  await click('下一页');
  await until("document.querySelectorAll('.archive-manager-row').length === 5");
  await run("document.querySelector('.settings-content').scrollTop=0");
  await new Promise(resolve => setTimeout(resolve, 100));
  fs.writeFileSync(path.join(root,'tmp/settings-archives-dark.png'), (await win.webContents.capturePage()).toPNG());
  await run("settingsProps.language='en'; settingsTheme='bright'; renderSettings()");
  win.setContentSize(760,850);
  await run("document.querySelector('.window-sidebar-toggle').click()");
  await until("!!document.querySelector('.desktop-shell.sidebar-is-collapsed') && !document.querySelector('.sidebar').getAnimations().length");
  await until("document.querySelector('.archive-manager-toolbar > button')?.textContent.includes('Restore all')");
  assert.equal(await run("Array.from(document.querySelectorAll('.archive-manager,.archive-manager-row')).every(el=>el.scrollWidth<=el.clientWidth+1)"), true);
  await new Promise(resolve => setTimeout(resolve, 100));
  fs.writeFileSync(path.join(root,'tmp/settings-archives-light.png'), (await win.webContents.capturePage()).toPNG());
  await click('Restore all');
  await until("document.querySelector('.archive-manager-empty')?.textContent.includes('Trash is empty')");
  assert.equal(await run('trashRows.length'), 0);
  console.log('Trash passed: permanent delete/cancel, remount, search, single/bulk restoration, parent projects, write failure, pagination and responsive bilingual settings.');
};
