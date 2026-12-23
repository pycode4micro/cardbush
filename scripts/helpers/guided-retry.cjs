const assert = require('node:assert/strict');

module.exports = async function guidedRetry({run, until}) {
  await run("window.savedRetryProps = {...chatProps}; updateChat({loading:false, activeConversationId:'session-b', sending:false, activeTurnId:''})");
  await run("updateChat({error:'A local edit failed', connectionRecovery: undefined})");
  await until("!!document.querySelector('.runtime-status-dismiss')", 'dismissible local error');
  assert.equal(await run("!!document.querySelector('.conversation-status.failed .runtime-status-action')"), false,
    'a backend refresh cannot retry a failed local operation');
  await run(`window.retryRefreshes = 0;
    window.retryCalls = [];
    const failedSegment = {role:'assistant', status:'failed', turnId:'guided', conversationId:'session-b',
      createdAt:'2026-09-05T00:00:04Z', content:'progress'};
    const guidance = {role:'user', turnId:'guided', conversationId:'session-b', createdAt:'2026-09-05T00:00:05Z',
      metadata: {name:'turn_guidance', turn_guidance:true, guidance_delivery:'sent'}};
    updateChat({error:null, onRefreshActiveSession:async () => {retryRefreshes++}, onRegenerate:async m => {retryCalls.push(m.id)}, messages:[
      {...failedSegment, id:'before-guidance',metadata:{segment_boundary:'turn_guidance',segment_complete:true,
        transcript_kind:'assistant_segment',stop_reason:'context_compaction_failed'}},
      {...guidance, id:'guidance-one',content:'Correction one'}, {...guidance,id:'guidance-two',content:'Correction two'},
      {...failedSegment, id:'tail-failure',content:'', createdAt:'2026-09-05T00:00:06Z',
        metadata:{transcript_kind:'assistant_final',stop_reason:'context_compaction_failed',retry_error:'Retry diagnostic'}}
    ]});`);
  await until("!!document.querySelector('.assistant-failure-notice .runtime-status-action')", 'retry on the failed tail');
  assert.equal(await run("document.querySelectorAll('.chat-panel .conversation-status.failed').length"), 1);
  assert.ok(await run("document.querySelector('.assistant-failure-notice').textContent.includes('Retry diagnostic')"));
  await run("document.querySelector('.assistant-failure-notice .runtime-status-action').click()");
  await until("retryCalls.join(',')==='tail-failure' && retryRefreshes===0", 'one real retry on the last segment only');
  await run("updateChat(savedRetryProps)");
  console.log('Guided retry passed: one terminal error, diagnostic details, correct action and no spurious refresh.');
};
