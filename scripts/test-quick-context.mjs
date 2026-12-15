import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadChatTranscript } from './helpers/load-chat-transcript.mjs';

const indexPath = path.resolve(import.meta.dirname, '../src/features/chat/quickContextIndex.ts');
const { indexContextTurns, contextTickWindow } = await loadChatTranscript({
  source: 'export * from ' + JSON.stringify(indexPath) + ';',
});
const message = (id, role, turnId, content=id, metadata={}) => ({ id, role, turnId, content, metadata });

test('turn navigation indexes only local question rows, excluding guidance and late replies', () => {
  const messages = [message('u0','user','t0'), message('a0','assistant','t0'),
    message('g0','user','t0','guide',{turn_guidance:true}), message('u1','user','t1'),
    message('final0','assistant','t0','final',{transcript_kind:'assistant_final'}),
    {...message('u2','user'),messageId:'server-u2'}, message('g2','user',undefined,'guide',{name:'turn_guidance'}),
    message('a2','assistant'), message('u3','user')];
  const index = indexContextTurns(messages);
  assert.deepEqual(Array.from(index.turns, m => m.id), ['u0','u1','u2','u3']);
  assert.equal(index.positions.get('u2'), 2, 'navigate with the id rendered on the transcript');
  assert.equal(index.positions.has('server-u2'), false, 'server aliases do not create extra stops');
  assert.equal(index.positions.has('missing'), false);
  assert.equal(index.replyFor(messages[0]), 'final', 'a delayed final belongs to its original turn');
  assert.equal(index.replyFor(messages[3]), '', 'a later prompt never inherits the earlier answer');
  assert.equal(index.replyFor(messages[5]), 'a2', 'legacy replies stay between prompts, ignoring guidance');
  assert.equal(index.replyFor(messages[8]), '');
  const prepended = indexContextTurns([message('older','user'),...messages]);
  assert.equal(prepended.positions.get('u0'), 1);
  assert.equal(prepended.turns[prepended.positions.get('u2')], messages[5]);
  assert.deepEqual(Array.from(indexContextTurns(messages.slice(5)).turns, m => m.id), ['u2','u3'], 'removed history is not retained');
});

test('10,000-turn indexing and repeated navigation do not read unrelated message content', () => {
  let contentReads=0, metadataReads=0;
  const messages=Array.from({length:10000},(_,i)=>['user','assistant'].map(role=>({
    id:`${role}-${i}`,role,get turnId(){metadataReads++;return `t${i}`;},
    get content(){contentReads++;return 'Long markdown '.repeat(1000);},
  }))).flat();
  const index=indexContextTurns(messages);
  assert.equal(contentReads,0,'indexing only needs metadata, not prompt/answer text');
  for(let i=0;i<1000;i++) assert.equal(index.positions.get('user-'+i),i);
  assert.equal(contentReads,0);
  assert.equal(metadataReads,0,'navigation never reads turn groups or scans replies');
  assert.ok(index.replyFor(index.turns[700]).startsWith('Long markdown'));
  const indexedReads = metadataReads;
  assert.ok(index.replyFor(index.turns[701]).length <= 4000);
  assert.equal(contentReads,2,'a preview only reads the requested answers');
  assert.ok(metadataReads <= indexedReads+2,'neighboring ticks reuse the same lazy reply index');
});

test('dense rails render a contiguous viewport and bounded overscan at every scroll position', () => {
  for(const count of [1,2,8,65,1000,10000]) for(const capacity of [2,8,32,96]) {
    for(const offset of [0,13.5,Math.floor(count/2)*9,count*9]) {
      const window=contextTickWindow(count,capacity,offset,9);
      assert.ok(window.start>=0&&window.end<=count);
      assert.ok(window.end-window.start<=Math.min(count,capacity+3));
      assert.ok(window.first>=window.start&&window.first<window.end);
      assert.equal(window.first,Math.min(Math.max(0,count-capacity),Math.floor(offset/9)));
    }
    assert.equal(contextTickWindow(count,capacity,0,9).start,0);
    assert.equal(contextTickWindow(count,capacity,count*9,9).end,count);
  }
  assert.deepEqual({...contextTickWindow(0,96,0,9)},{first:0,start:0,end:0});
});
