const assert = require('node:assert/strict');
module.exports = async ({ run, until, pause }) => {
  await run(`
    window.pageReads = [];
    window.readHistoryPage = (id, options) => new Promise((resolve, reject) => pageReads.push({id,options,resolve,reject}));
    window.makeHistoryResult = (first, last, revision = 0) => ({conversation:{id:'a',title:'A'},toolExecutions:[],
      messages:Array.from({length:last-first+1},(_,i)=>({id:'m'+(first+i),role:'user',content:'message '+(first+i),turnSequence:first+i})),
      historyPage:{firstTurnSequence:first,totalTurns:40,historyRevision:revision,nextCursor:first>1?{beforeTurnSequence:first,historyRevision:revision}:null}});
    function HistoryFixture() {
      const [messages,setMessages] = React.useState({}); const [active,setActive] = React.useState('a');
      const pages = views.useConversationHistoryPages({read:readHistoryPage,activeId:active,messages,setMessages,
        refresh:async id=>{const result=await pageFixture.pages.read(id);setMessages(value=>({...value,[id]:result.messages}));}});
      window.pageFixture={messages,pages,setMessages,setActive};
      return h('div',null,'history fixture');
    }
    renderView(h(React.StrictMode,null,h(HistoryFixture)));
  `);
  await until('!!window.pageFixture', 'history hook mounted');
  await run(`void pageFixture.pages.read('a').then(result => pageFixture.setMessages(value=>({...value,a:result.messages})))`);
  await until('pageReads.length===1', 'tail requested');
  assert.deepEqual(await run('pageReads[0].options.page'), {limit:4}, 'entry fetches a small tail');
  await run('pageReads[0].resolve(makeHistoryResult(37,40))');
  await until('pageFixture.messages.a?.length===4 && pageFixture.pages.hasMore', 'first page published with cursor');
  await run('void pageFixture.pages.loadOlder(); void pageFixture.pages.loadOlder()');
  await until('pageReads.length===2', 'older requested once');
  assert.deepEqual(await run('pageReads[1].options.page'), {cursor:{beforeTurnSequence:37,historyRevision:0},limit:6}, 'older turns use bounded cursor paging');
  await run(`pageFixture.setMessages(value=>({...value,a:[...value.a,{id:'live',role:'assistant',content:'live output'}]}));`);
  await pause(20);
  await run('pageReads[1].resolve(makeHistoryResult(1,36))');
  await until('pageFixture.messages.a?.length===41', 'older messages join live tail');
  assert.equal(await run('pageFixture.messages.a.at(-1).id'), 'live');
  assert.equal(await run('pageFixture.pages.hasMore'), false);
  await run(`void pageFixture.pages.read('a').then(result=>pageFixture.setMessages(value=>({...value,a:result.messages})));`);
  await until('pageReads.length===3', 'tail refreshed');
  assert.deepEqual(await run('pageReads[2].options.page'), {limit:4}, 'background refresh keeps the same tail size');
  await run('pageReads[2].resolve(makeHistoryResult(37,40))');
  await until('pageFixture.messages.a.length===40', 'refresh preserves previously loaded history');
  assert.equal(await run('pageFixture.messages.a[0].id'), 'm1');
  await run(`void pageFixture.pages.read('a').then(result=>pageFixture.setMessages(value=>({...value,a:result.messages})));`);
  await until('pageReads.length===4', 'new history branch requested');
  await run('pageReads[3].resolve(makeHistoryResult(21,40,7))');
  await until('pageFixture.messages.a.length===20 && pageFixture.pages.hasMore', 'new branch resets old window');
  await run('void pageFixture.pages.loadOlder()');
  await until('pageReads.length===5', 'older pending before eviction');
  await run('pageFixture.setMessages({b:[]});pageFixture.setActive("b")');
  await until('pageReads[4].options.signal.aborted', 'evicted read cancelled');
  await run('pageReads[4].resolve(makeHistoryResult(1,20,7))');
  await pause(50);
  assert.equal(await run('pageFixture.messages.a===undefined'), true, 'late history cannot resurrect an evicted session');
  await run(`pageFixture.setActive('a');void pageFixture.pages.read('a').then(result=>pageFixture.setMessages(value=>({...value,a:result.messages})));`);
  await until('pageReads.length===6','read new branch after eviction');
  await run('pageReads[5].resolve(makeHistoryResult(21,40,8))');
  await until('pageFixture.pages.hasMore','new branch is ready');
  await run('void pageFixture.pages.loadOlder()'); await until('pageReads.length===7','stale cursor request');
  await run('pageReads[6].reject(Error("Session history changed. Refresh the conversation."))');
  await until('pageFixture.pages.needsRefresh','supersession requires a refresh');
  await run('void pageFixture.pages.loadOlder()'); await until('pageReads.length===8','refresh uses ordinary reader');
  assert.equal(await run('pageReads[7].options.page.cursor===undefined'),true);
  await run('pageReads[7].resolve(makeHistoryResult(21,40,9))');
  await until('!pageFixture.pages.needsRefresh && !pageFixture.pages.loadingOlder','fresh branch replaces stale cursor');
  const request = async (action, first, last, revision = 9) => {
    const count = await run('pageReads.length');
    await run(`void pageFixture.pages.${action}`);
    await until('pageReads.length===' + (count + 1), action + ' requested one page');
    assert.equal(await run('pageReads.at(-1).options.page.cursor.beforeTurnSequence'), last + 1, 'uses original journal position');
    await run(`pageReads.at(-1).resolve(makeHistoryResult(${first},${last},${revision}))`);
    await until('!pageFixture.pages.loadingOlder', action + ' settled');
  };
  await request('loadMarks()',15,20);
  assert.equal(await run('pageFixture.messages.a[0].id'), 'm21', 'browsing ticks never inserts bodies');
  await request('loadMarks()',9,14);
  await request('loadMarks()',3,8);
  await request('loadMarks()',1,2);
  assert.deepEqual(await run('[pageFixture.pages.marks.length,pageFixture.pages.hasEarlierMarks,pageFixture.pages.hasMore]'),
    [20,false,true],'body and rail have independent paging boundaries');
  await run('void pageFixture.pages.locate("m4")');
  await until('pageFixture.pages.loadingOlder','slow jump in flight');
  await request('locate("m2")',1,2);
  assert.equal(await run('pageReads.at(-2).options.signal.aborted'),true);
  await run('pageReads.at(-2).resolve(makeHistoryResult(3,8,9))');
  await pause(25);
  assert.deepEqual(await run('[pageFixture.messages.a[0].id,pageFixture.pages.gapBefore,pageFixture.pages.hasMore]'),
    ['m1',21,false], 'late jump does not replace the most recent choice');
  await request('loadNewer()',3,8);
  await request('loadNewer()',9,14);
  await request('loadNewer()',15,20);
  assert.deepEqual(await run('[pageFixture.messages.a[0].id,pageFixture.messages.a.length,!!pageFixture.pages.gapBefore]'),
    ['m3',38,false],'fourth page replaces the farthest page');
  await request('loadOlder()',1,2);
  assert.equal(await run('pageFixture.messages.a.map(m=>m.turnSequence).join(",")'),
    [...Array.from({length:14},(_,i)=>i+1),...Array.from({length:20},(_,i)=>i+21)].join(','),'no duplicates or reordered turns');
  await run('void pageFixture.pages.loadNewer()');
  await until('pageFixture.pages.loadingOlder','pending before return to latest');
  await run(`pageFixture.pages.cancelPending(); pageFixture.pages.releaseHistory();
    pageFixture.setMessages(prev=>({...prev,a:[...prev.a,{id:'live2',role:'assistant',content:'active'}]}));
    pageReads.at(-1).resolve(makeHistoryResult(15,20,9))`);
  await until('pageFixture.messages.a.length===21','history released');
  assert.deepEqual(await run('[pageFixture.messages.a[0].id,pageFixture.messages.a.at(-1).id,pageFixture.pages.marks.length]'),
    ['m21','live2',20],'release keeps live tail and every known address');
  await request('locate("m8")',3,8,10);
  assert.equal(await run('pageFixture.pages.needsRefresh'), true,'a wrong journal revision cannot repopulate an evicted page');
  assert.equal(await run('pageFixture.messages.a[0].id'),'m21');
  await run(`
    window.railRequests = [];
    window.railRead = async (id,{page}) => {
      const end = (page.cursor?.beforeTurnSequence ?? 65)-1;
      railRequests.push(end);
      const result = makeHistoryResult(Math.max(1,end-page.limit+1),end);
      result.historyPage.totalTurns = 64;
      result.messages=result.messages.flatMap(m=>[
        {...m,turnId:'t'+m.turnSequence,metadata:{payload:'private'},attachments:[]},
        {...m,turnId:'t'+m.turnSequence,id:'answer'+m.turnSequence,role:'assistant',content:('Reply '+m.turnSequence+'\\n\\n').repeat(45)}
      ]);
      return result;
    };
    function RailFixture(){
      const [messages,setMessages]=React.useState({});
      const pages=views.useConversationHistoryPages({activeId:'a',read:railRead,messages,setMessages});
      window.railFixture={pages,messages,setMessages};
      return h(views.ChatPanel,{...chatProps,activeConversationId:'a',messages:messages.a??[],historyPages:pages,loading:false,historyLoading:false});
    }
    window.readerList=()=>document.querySelector('.message-list');
    window.tickAt=id=>document.querySelector('[data-turn-message-id="'+id+'"]');
    window.railWheel=()=>document.querySelector('.quick-context-handle').dispatchEvent(new WheelEvent('wheel',{deltaY:-120,bubbles:true,cancelable:true}));
    renderView(h(RailFixture));void 0;
  `);
  await until('!!window.railFixture','paging panel mounted');
  await run("railFixture.pages.read('a').then(result=>railFixture.setMessages({a:result.messages}))");
  await until('!!tickAt("m64") && !!document.querySelector(".quick-context-earlier")','sparse rail allows earlier history');
  await pause(300);
  const bottom=await run('readerList().scrollTop');
  await run('railWheel();railWheel();railWheel();void 0');
  await until('!!tickAt("m55")','empty part of the rail can load history');
  assert.deepEqual(await run('[railRequests,railFixture.messages.a.length,readerList().scrollTop]'),[[64,60],8,bottom]);
  assert.deepEqual(await run('railFixture.pages.marks.map(m=>[!!m.prompt.metadata,!!m.prompt.attachments,m.reply.length<=600]).every(([a,b,c])=>!a&&!b&&c)'),true);
  await run('document.querySelector(".quick-context-earlier").click()');
  await until('!!tickAt("m49")','earlier button pages independently');
  await run('tickAt("m51").click()');
  await until('!!document.querySelector("[data-message-id=m51]") && !!document.querySelector("[data-history-newer]")','jump loads the requested page and reveals newer gap');
  await pause(200);
  assert.ok(await run('Math.abs(document.querySelector("[data-message-id=m51]").getBoundingClientRect().top-readerList().getBoundingClientRect().top-16)<3'),'jump lands on selected prompt');
  await run('readerList().dispatchEvent(new WheelEvent("wheel",{deltaY:100,bubbles:true})); readerList().scrollTop=document.querySelector("[data-history-newer]").offsetTop-readerList().clientHeight;void 0');
  await until('!!document.querySelector("[data-message-id=m58]") && !document.querySelector("[data-history-newer]")','scroll toward the tail fills the gap');
  await run('readerList().scrollTop=readerList().scrollHeight;void 0');
  await until('railFixture.messages.a.length===8 && !!tickAt("m51")','manual return frees messages but not ticks');
  await run('tickAt("m51").click()');
  await until('!!document.querySelector("[data-message-id=m51]") && !!document.querySelector(".scroll-bottom")','released tick loads again');
  await run('document.querySelector(".scroll-bottom").click()');
  await until('railFixture.messages.a.length===8 && !!tickAt("m51")','jump to latest frees bodies and retains ticks');
  assert.deepEqual(await run('railRequests'),[64,60,54,54,60,54],'no full reload or extra page fetch during jumps');
  // Keep one mounted panel throughout. Reopening a released page must not
  // accumulate duplicate ticks, message rows or click handlers.
  await run(`window.savedMarks=railFixture.pages.marks;
    window.liveRows=readerList().querySelectorAll('.message-list-item').length;void 0`);
  for (const id of ['m52','m58','m49','m58']) {
    const before = await run('railRequests.length');
    await run(`tickAt("${id}").click()`);
    await until(`!!readerList().querySelector('[data-message-id="${id}"]')`, 'revisit released history');
    if (id === 'm49') {
      await pause(200);
      assert.equal(await run('railRequests.length'), before + 1, 'a jump near the upper edge does not fetch another page');
    }
    await run('readerList().scrollTop=readerList().scrollHeight;void 0');
    await until('!railFixture.pages.hasBodies && readerList().querySelectorAll(".message-list-item").length===liveRows',
      'only the original live viewport remains mounted');
    assert.deepEqual(await run(`[railFixture.pages.marks===savedMarks,railFixture.messages.a.length,
      document.querySelectorAll('.quick-context-tick').length,railRequests.length]`),[true,8,16,before+1],
      'each revisit reuses the same marks and performs exactly one read');
  }
  await run('delete window.savedMarks;delete window.liveRows;void 0');
  await run('updateChat({historyPages:undefined})');
  console.log('History paging passed: initial cursor, deduplication, live tail, refresh, branch invalidation and eviction fences.');
};
