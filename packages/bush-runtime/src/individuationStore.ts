import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { MAX_MEMORY_NOTE_TOKENS, type IndividuationSettings, type PersonalizationStatus, type SummaryForUserInput,
  type PersonalProfile, type MemoryNote, type CheckHabitInput, type MemoryRead, type MemoryChange, type AssistantFeedbackInput } from '@cardbush/bush-protocol';
import { feedbackRecordId, writeAssistantFeedback } from './individuationFeedback.js';
import { Bm25Retriever } from './bm25Retrieval.js';
import { boundedMemoryText, memoryHash, memoryTerms, memoryTokens, normalizedMemory } from './individuationText.js';
import { activeMemory, memoryView, hasFeedbackSupport, memoryMetadata as metadata, initializeMemoryJournal, indexMemoryRecord, getMemoryRow,
  memoryHistoryFull, recordMemoryChange, canUndoMemoryChange, undoMemoryChange, AUTOMATIC_HABIT_MERGE, AUTOMATIC_HABIT_RETIREMENT, type MemoryJournalRow } from './individuationJournal.js';

export type MemoryOwner = { sessionId: string; turnId: string; operationId?:string };
export type MemoryRow = { seq: number; id: string; kind: 'habit'|'prediction'|'note'|'evidence'|'feedback'; text: string;
  scope: number; tokens: number; revision: number; created: number; updated: number; observations: number;
  hits: number; misses: number; metadata: string; state:'active'|'retracted'|'disputed'|'superseded'|'consolidated';
  origin:'agent'|'user'|'summary';applies_when:string;expires:number|null;confirmed:number|null;rejected:number|null;replaced_by:string };
export type MemoryStage = 'events'|'habits';
export type MemorySnapshot = { lease: string; stage: MemoryStage; records: MemoryRow[]; tokens: number; fingerprint: string; retryKey: string;
  reviewedPairs?: string[]; reviewPairs?: Array<[string, string]>; automaticPairs?: Array<[string, string]> };
export type MemorySummaryRejection = { kind: 'habit'|'prediction'|'review'; index: number; reason: string; sources: string[] };
export type MemorySummary = { habits: Array<MemoryNote & { sources: string[] }>; predictions: Array<MemoryNote & { sources: string[] }>;
  reviews: Array<{ prediction: string; evidence: string; outcome: 'hit'|'miss'|'unknown'; reason: string; quote?:string }> };
export class MemorySummaryValidationError extends Error {
  constructor(readonly reason:'history_full'|'unsupported_sources'|'unsupported_promotion'|'invalid_review'|'insufficient_reduction'|'disabled_category'|'note_too_long'|'condition_lost'|'expired_output'|'retired_source',message:string,readonly detail?:string) { super(message); }
}
const mask = (settings: IndividuationSettings) => (settings.habits ? 1 : 0) | (settings.predictions ? 2 : 0);
const emptyStatus = (): PersonalizationStatus => ({ estimatedTokens:0,eventTokens:0,habitTokens:0,evidenceRecords:0,evidenceTokens:0,records:0,habits:0,predictions:0,notes:0,feedback:0,hits:0,misses:0,running:false,lastSummaryAt:null,lastError:null,inactiveRecords:0,historyChanges:0 });
// Storage guards are independent of recall budgets and optional model consolidation thresholds.
export const MAX_ACTIVE_MEMORY_RECORDS=8000;
export const MAX_ACTIVE_EVIDENCE_RECORDS=8000;
const dayMs = 86_400_000;
const counterexampleAge = 90 * dayMs;
// An explicitly requested consolidation accounts for all of its material. This
// is a result-size check, not the storage-admission or recall budget.
const consolidationTokens=(status:PersonalizationStatus)=>status.estimatedTokens+(status.evidenceTokens??0);
const isForecast = (row: MemoryRow) => row.kind==='prediction' || row.kind==='note' && (row.scope & 2)!==0;

type MemoryHit = MemoryRow & {relevance: number};

/** Rerank only the bounded, visible index hits. Keep SQL order for ties and
 * weak single-term hits. No source messages or review metadata enter BM25. */
function rankMemoryHits(hits: MemoryHit[], query: string) {
  if (hits.length < 2 || hits[1]!.relevance < 2) return;
  const retriever = new Bm25Retriever(text => {
    // Use the index's distinct terms and per-field limit. Repeating a word
    // within a field cannot inflate its frequency.
    const terms = memoryTerms(text);
    return { frequencies: new Map(terms.map(term => [term, 1])), length: terms.length };
  });
  const documents = hits.map(row => ({
    id: row.id,
    // Give the explicit applicability field twice the weight of the body.
    texts: [row.text, row.applies_when, row.applies_when],
  }));
  const scores = new Map(retriever.search(documents, [query]).map(({record, score}) => [record.id, score]));
  const phrase = normalizedMemory(query);
  for (const row of hits) {
    if (row.relevance < 2) scores.delete(row.id);
    else if (normalizedMemory(row.text) === phrase || normalizedMemory(row.applies_when) === phrase)
      scores.set(row.id, Number.MAX_VALUE);
  }
  hits.sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0));
}

/** Fit the evidence label inside the existing search/list budget. Preserve all
 * non-empty retirement details and always return full records on ID reads. */
function memoryExcerpt(row: MemoryRow, now: number, remaining: number, pageBudget = remaining) {
  const record: MemoryRead['memories'][number] = memoryView(row, now, '');
  if (record.kind === 'habit' && record.state === 'active') {
    if (!record.content_cleared) delete record.content_cleared;
    if (!record.replaced_by?.length) delete record.replaced_by;
  }
  const overhead = memoryTokens(JSON.stringify(record));
  const available = remaining - overhead;
  if (available < 24) return overhead + 24 > pageBudget ? 'oversized' : 'page_full';
  record.text = boundedMemoryText(row.text, Math.min(180, available - 8));
  record.truncated = record.text !== row.text;
  const cost = memoryTokens(JSON.stringify(record));
  if (cost > remaining) return cost > pageBudget ? 'oversized' : 'page_full';
  return { record, cost };
}

function reviewIssue(prediction:MemoryRow|undefined,evidence:MemoryRow|undefined):string|undefined {
  if(!prediction||!evidence)return 'unknown_record';
  if(!isForecast(prediction))return 'not_prediction';
  if(evidence.kind!=='evidence')return 'not_user_evidence';
  if(evidence.seq<=prediction.seq||evidence.created<prediction.created)return 'evidence_not_subsequent';
  if(!metadata(evidence).related?.includes(prediction.id))return 'evidence_not_linked';
}
/** The model and the persistence validator share the exact same eligibility rule. */
export function memoryReviewCandidates(records:MemoryRow[]):Map<string,string[]> {
  const originals=new Map(records.map(row=>[row.id,row]));
  return new Map(records.filter(row=>row.kind==='evidence').map(evidence=>[evidence.id,
    [...new Set(metadata(evidence).related??[])].filter(id=>!reviewIssue(originals.get(id),evidence))]));
}
const exactMemoryHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const noteIdentity = (note: MemoryNote) => [note.text.trim(), note.applies_when?.trim() ?? '', note.expires_at ?? ''];
function noteId(db: DatabaseSync, kind: string, note: MemoryNote) {
  const identity = noteIdentity(note);
  const legacyId = `${kind}_${memoryHash(JSON.stringify(identity))}`;
  const legacy = getMemoryRow(db, legacyId);
  if (legacy) {
    // A cleared legacy tombstone can no longer prove its original text. It
    // must still require review instead of silently resurrecting that habit.
    if (!legacy.text && legacy.state !== 'active') return legacyId;
    if (legacy.text.trim() === identity[0] && legacy.applies_when === identity[1] &&
        (!note.expires_at || legacy.expires === Date.parse(note.expires_at))) return legacyId;
  }
  return `${kind}_${exactMemoryHash(identity).slice(0, 24)}`;
}
const stageFingerprint = (stage:MemoryStage,retryKey:string,rows:MemoryRow[]) => createHash('sha256').update(JSON.stringify([stage,retryKey,rows.map(row=>[row.id,row.revision])])).digest('hex');

/** One host-local database. SQL operations are short; no model request holds a transaction open. */
export class IndividuationStore {
  constructor(readonly path: string, private readonly now = Date.now) {}
  private async transaction<T>(run: (db: DatabaseSync, now: number) => T, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const { DatabaseSync } = await import('node:sqlite');
    signal?.throwIfAborted();
    if (this.path !== ':memory:') {
      mkdirSync(dirname(this.path), { recursive: true, mode:0o700 });
      try { closeSync(openSync(this.path,'ax',0o600)); } catch(error) { if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error; }
    }
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS memory_records(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,kind TEXT NOT NULL,
          text TEXT NOT NULL,scope INTEGER NOT NULL,tokens INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 1,
          created INTEGER NOT NULL,updated INTEGER NOT NULL,observations INTEGER NOT NULL DEFAULT 1,
          hits INTEGER NOT NULL DEFAULT 0,misses INTEGER NOT NULL DEFAULT 0,metadata TEXT NOT NULL DEFAULT '{}');
        CREATE INDEX IF NOT EXISTS memory_kind ON memory_records(kind,updated DESC);
        CREATE TABLE IF NOT EXISTS personal_profile(id INTEGER PRIMARY KEY CHECK(id=1), preferred_name TEXT NOT NULL, habit_id TEXT);
        CREATE TABLE IF NOT EXISTS personal_profile_avatar(profile_id INTEGER PRIMARY KEY REFERENCES personal_profile(id) ON DELETE CASCADE, image TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS memory_terms(record_id TEXT REFERENCES memory_records(id) ON DELETE CASCADE,term TEXT,PRIMARY KEY(term,record_id));
        CREATE TABLE IF NOT EXISTS memory_origins(record_id TEXT REFERENCES memory_records(id) ON DELETE CASCADE,owner TEXT,PRIMARY KEY(record_id,owner));
        CREATE TABLE IF NOT EXISTS memory_reviews(id TEXT PRIMARY KEY,outcome TEXT,reason TEXT,updated INTEGER);
        CREATE TABLE IF NOT EXISTS memory_state(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER DEFAULT 0,
          lease TEXT,lease_until INTEGER DEFAULT 0,retry_after INTEGER DEFAULT 0,last_summary INTEGER,last_error TEXT,hits INTEGER DEFAULT 0,misses INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS memory_summary_attempts(fingerprint TEXT PRIMARY KEY,code TEXT NOT NULL,retry_after INTEGER,updated INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS memory_automatic_habits(id INTEGER PRIMARY KEY CHECK(id=1),started INTEGER NOT NULL,fingerprint TEXT NOT NULL);
        INSERT OR IGNORE INTO memory_state(id) VALUES(1); BEGIN IMMEDIATE;`);
      initializeMemoryJournal(db);
      const reviewColumns = new Set(db.prepare('PRAGMA table_info(memory_reviews)').all().map(row => row.name));
      for (const column of ['prediction','evidence','turn_key']) if (!reviewColumns.has(column)) db.exec(`ALTER TABLE memory_reviews ADD COLUMN ${column} TEXT`);
      db.exec('CREATE INDEX IF NOT EXISTS memory_review_turn ON memory_reviews(prediction,turn_key,outcome)');
      if(!reviewColumns.has('turn_key'))for(const evidence of db.prepare("SELECT * FROM memory_records WHERE kind='evidence'").all() as MemoryRow[]){
        const meta=metadata(evidence),turnKey=meta.session&&meta.turn?memoryHash(`${meta.session}:${meta.turn}`):evidence.id;
        for(const prediction of meta.related??[])db.prepare('UPDATE memory_reviews SET prediction=?,evidence=?,turn_key=? WHERE id=?')
          .run(prediction,evidence.id,turnKey,memoryHash(`${prediction}:${evidence.id}`));
      }
      // Import the old structured records once; predictions remain hypotheses, never queued actions.
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='individuation'").get()) {
        const old=db.prepare('SELECT * FROM individuation').all() as Array<Record<string,unknown>>;
        for(const row of old) {
          const body=JSON.parse(String(row.body));
          const text=row.kind==='habit' ? `${body.content}\n${body.evidence ?? ''}` : `${body.trigger} → ${body.action}\n${body.reason ?? ''}`;
          this.insert(db,row.kind==='habit'?'habit':'prediction',{text},row.kind==='habit'?1:2,{sessionId:String(row.session_id),turnId:String(row.turn_id)},Number(row.updated_at),{});
        }
        db.exec('DROP TABLE individuation');
      }
      const result=run(db,this.now()); signal?.throwIfAborted(); db.exec('COMMIT'); return result;
    } catch(error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    finally { db.close(); }
  }
  private insert(db: DatabaseSync, kind: MemoryRow['kind'], note: MemoryNote, scope: number, owner: MemoryOwner, now: number,
    meta: Record<string,unknown>, id = `${kind}_${memoryHash(`${scope}:${note.text}`)}`): { id:string; changed:boolean } {
    const origin=memoryHash(`${owner.sessionId}:${owner.turnId}`);
    const existing=db.prepare('SELECT * FROM memory_records WHERE id=?').get(id) as MemoryRow|undefined;
    if(existing) {
      if(existing.observations>=100 || !db.prepare('INSERT OR IGNORE INTO memory_origins VALUES(?,?)').run(id,origin).changes) return {id,changed:false};
      db.prepare('UPDATE memory_records SET observations=observations+1,updated=?,revision=revision+1 WHERE id=?').run(now,id);
    } else {
      const {text,applies_when=''}=note;
      const tokens=memoryTokens(text+JSON.stringify(meta))+memoryTokens(applies_when);
      db.prepare('INSERT INTO memory_records(id,kind,text,applies_when,scope,tokens,created,updated,metadata) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id,kind,text,applies_when,scope,tokens,now,now,JSON.stringify(meta));
      db.prepare('INSERT INTO memory_origins VALUES(?,?)').run(id,origin);
      indexMemoryRecord(db, {id,text,applies_when}, 'insert');
    }
    db.exec('UPDATE memory_state SET revision=revision+1 WHERE id=1'); return {id,changed:true};
  }
  private profileState(db: DatabaseSync, now: number) {
    const row = db.prepare('SELECT preferred_name,habit_id,image FROM personal_profile LEFT JOIN personal_profile_avatar ON profile_id=id WHERE id=1').get();
    if (!row) return { profile: null, habit: undefined };
    let habit = row.habit_id ? getMemoryRow(db, String(row.habit_id)) : undefined;
    const visited = new Set<string>();
    // A correction made in Memory settings replaces the record. Follow its current version.
    while (habit?.state === 'superseded' && !visited.has(habit.id)) {
      visited.add(habit.id);
      habit = getMemoryRow(db, JSON.parse(habit.replaced_by)[0] ?? '');
    }
    if (habit && (habit.kind !== 'habit' || !activeMemory(habit, now))) habit = undefined;
    return { profile: { preferredName: String(row.preferred_name), habits: habit?.text ?? '',
      ...(typeof row.image === 'string' ? { avatar: row.image } : {}) }, habit };
  }

  async preferredName(signal?: AbortSignal): Promise<string | undefined> {
    if (!existsSync(this.path)) return;
    return this.transaction(db => db.prepare('SELECT preferred_name FROM personal_profile WHERE id=1').get()?.preferred_name as string | undefined, signal);
  }

  async personalProfile(signal?: AbortSignal): Promise<PersonalProfile | null> {
    if (!existsSync(this.path)) return null;
    return this.transaction((db, now) => this.profileState(db, now).profile, signal);
  }

  async savePersonalProfile(next: PersonalProfile, previous: PersonalProfile | null, signal?: AbortSignal) {
    return this.transaction((db, now) => {
      const { profile, habit } = this.profileState(db, now);
      if (profile?.preferredName === next.preferredName && profile.habits === next.habits && profile.avatar === next.avatar) return next;
      if (previous?.preferredName !== profile?.preferredName || previous?.habits !== profile?.habits || previous?.avatar !== profile?.avatar)
        throw new Error('personal_profile_changed');
      let id = habit?.id ?? null;
      if ((habit?.text ?? '') !== next.habits) {
        id = next.habits ? 'habit_' + randomUUID() : null;
        if (id) {
          this.insert(db, 'habit', {text:next.habits}, 1, {sessionId:'personal-profile',turnId:id}, now, {}, id);
          db.prepare("UPDATE memory_records SET origin='user',confirmed=? WHERE id=?").run(now,id);
        }
        if (habit) {
          db.prepare("UPDATE memory_records SET state=?,updated=?,revision=revision+1,replaced_by=? WHERE id=?")
            .run(id ? 'superseded' : 'retracted', now, JSON.stringify(id ? [id] : []), habit.id);
          db.exec('UPDATE memory_state SET revision=revision+1 WHERE id=1');
        }
      }
      db.prepare('INSERT INTO personal_profile VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET preferred_name=excluded.preferred_name,habit_id=excluded.habit_id')
        .run(next.preferredName,id);
      if (next.avatar !== profile?.avatar) {
        if (next.avatar) db.prepare('INSERT INTO personal_profile_avatar(profile_id,image) VALUES(1,?) ON CONFLICT(profile_id) DO UPDATE SET image=excluded.image').run(next.avatar);
        else db.prepare('DELETE FROM personal_profile_avatar WHERE profile_id=1').run();
      }
      return next;
    },signal);
  }

  private full(db: DatabaseSync, additional=1) {
    const total=db.prepare("SELECT COUNT(*) count FROM memory_records WHERE kind!='evidence' AND state='active' AND (expires IS NULL OR expires>?)").get(this.now())!;
    return additional>0 && Number(total.count)+additional>MAX_ACTIVE_MEMORY_RECORDS;
  }
  async summarize(input: SummaryForUserInput, settings: IndividuationSettings, owner: MemoryOwner, user = '', signal?:AbortSignal) {
    signal?.throwIfAborted();
    const writes:Array<{category:'habit'|'prediction';status:'created'|'deduplicated'|'rejected'|'skipped';id?:string;reason?:string}>=[];
    const entries=([['habit',1,settings.habits],['prediction',2,settings.predictions]] as const).flatMap(([kind,scope,enabled])=>{
      const note=input[kind];if(!note)return [];
      if(!enabled){writes.push({category:kind,status:'skipped',reason:'category_disabled'});return [];}
      return [{kind,scope,note}];
    });
    if(!entries.length)return {saved:false,writes};
    const invalid=entries.find(entry=>memoryTokens(entry.note.text+' '+(entry.note.applies_when??''))>MAX_MEMORY_NOTE_TOKENS || entry.note.expires_at&&Date.parse(entry.note.expires_at)<=this.now());
    if(invalid)return {saved:false,writes:[...writes,...entries.map(entry=>({category:entry.kind,status:'rejected' as const,
      reason:entry===invalid?(entry.note.expires_at&&Date.parse(entry.note.expires_at)<=this.now()?'already_expired':'note_too_long'):'atomic_write_rejected'}))]};
    return this.transaction((db,now)=>this.withReceipt(db,owner,input,now,()=>{
      const identified = entries.map(entry => ({ ...entry, id: noteId(db, entry.kind, entry.note) }));
      const additions = identified.filter(({ id }) => !getMemoryRow(db, id)).length;
      const blocked=this.full(db,additions)?'memory_capacity_reached':memoryHistoryFull(db)?'history_full':undefined;
      if(blocked)return {saved:false,writes:[...writes,...entries.map(entry=>({category:entry.kind,status:'rejected' as const,reason:blocked}))]};
      const before:MemoryRow[]=[],changed:string[]=[];
      for(const {kind,scope,note,id} of identified) {
        const existing=getMemoryRow(db,id);
        if(existing&&!activeMemory(existing,now)){writes.push({category:kind,status:'rejected',id,reason:'inactive_record_requires_review'});continue;}
        if(existing)before.push(existing);
        const added=this.insert(db,kind,note,scope,owner,now,{user:boundedMemoryText(user,240),session:owner.sessionId,turn:owner.turnId},id);
        if(!existing) {
          const expires=note.expires_at?Date.parse(note.expires_at):kind==='prediction'?now+7*86400000:null;
          db.prepare('UPDATE memory_records SET expires=? WHERE id=?').run(expires,id);
        }
        if(added.changed)changed.push(id);
        writes.push({category:kind,status:existing?'deduplicated':'created',id});
      }
      if(changed.length)recordMemoryChange(db,before.filter(row=>changed.includes(row.id)),changed,'agent','Record memory',now);
      return {saved:writes.some(entry=>entry.status==='created'||entry.status==='deduplicated'),writes};
    }),signal);
  }
  async feedback(input:AssistantFeedbackInput,settings:IndividuationSettings,operationId:string,
    context?:{user:string;assistant:string},signal?:AbortSignal) {
    signal?.throwIfAborted();
    if(input.rating&&!settings.habits)return {status:'disabled'};
    if(!input.rating&&!existsSync(this.path))return {status:'ok'};
    const owner={sessionId:input.sessionId,turnId:input.turnId ?? `journal:${input.messageId}`,operationId};
    return this.transaction((db,now)=>this.withReceipt(db,owner,input,now,()=>{
      if(input.rating&&this.full(db)&&!getMemoryRow(db,feedbackRecordId(input)))return {status:'rejected',reason:'memory_capacity_reached'};
      return writeAssistantFeedback(db,now,input,context);
    }),signal);
  }
  private withReceipt<T>(db:DatabaseSync,owner:MemoryOwner,input:unknown,now:number,run:()=>T):T {
    const fingerprint = exactMemoryHash(input);
    const key = exactMemoryHash([owner.sessionId, owner.turnId, owner.operationId ?? null, owner.operationId ? null : fingerprint]);
    const prior=db.prepare('SELECT fingerprint,result FROM memory_receipts WHERE id=?').get(key);
    if(prior){if(prior.fingerprint!==fingerprint)throw new Error('Memory operation ID was reused with different input.');return JSON.parse(String(prior.result)) as T;}
    // Old receipts stored only a lossy fingerprint. Do not replay ambiguous
    // arguments or execute the same in-flight operation again after upgrade.
    if (owner.operationId && db.prepare('SELECT 1 FROM memory_receipts WHERE id=?')
      .get(memoryHash(`${owner.sessionId}:${owner.turnId}:${owner.operationId}`))) {
      throw new Error('The legacy memory operation receipt cannot verify the original input.');
    }
    const result=run();db.prepare('INSERT INTO memory_receipts VALUES(?,?,?,?)').run(key,fingerprint,JSON.stringify(result),now);
    db.exec('DELETE FROM memory_receipts WHERE id NOT IN (SELECT id FROM memory_receipts ORDER BY created DESC LIMIT 10000)');return result;
  }
  private search(db: DatabaseSync, query:string, settings:IndividuationSettings,now=this.now(),kind?:CheckHabitInput['kind'],rank=false): MemoryRow[] & {capped?:boolean} {
    const enabled=mask(settings), terms=memoryTerms(query);
    if(query && !terms.length) return [];
    if(!query) return db.prepare("SELECT * FROM memory_records WHERE kind!='evidence' AND state='active' AND (expires IS NULL OR expires>?) AND (scope & ?)=scope AND (? IS NULL OR kind=?) ORDER BY kind='habit' DESC,updated DESC,id LIMIT 64").all(now,enabled,kind??null,kind??null) as MemoryRow[];
    const rows=db.prepare(`SELECT r.*,COUNT(DISTINCT t.term) relevance FROM memory_records r JOIN memory_terms t ON r.id=t.record_id
      WHERE t.term IN (${terms.map(()=>'?').join(',')}) AND r.kind!='evidence' AND r.state='active' AND (r.expires IS NULL OR r.expires>?) AND (r.scope & ?)=r.scope AND (? IS NULL OR r.kind=?)
      GROUP BY r.id ORDER BY relevance DESC,r.kind='habit' DESC,r.updated DESC,r.id LIMIT 64`).all(...terms,now,enabled,kind??null,kind??null) as MemoryHit[];
    const hits=rows.filter(row=>row.relevance>=Math.min(2,terms.length) || terms.some(term=>term.length>=3 && (row.text+' '+row.applies_when).toLocaleLowerCase().includes(term)));
    if(rank)rankMemoryHits(hits,query);
    return Object.assign(hits,{capped:rows.length>=64});
  }
  async read(input:CheckHabitInput,settings:IndividuationSettings,excluded:readonly string[]=[],budget=1000,signal?:AbortSignal):Promise<MemoryRead> {
    signal?.throwIfAborted();
    const base:MemoryRead={status:!mask(settings)?'disabled':input.ids?'not_found':'no_match',memories:[],matched_count:0,count_capped:false,
      disabled_categories:[...(!settings.habits?['habit' as const]:[]),...(!settings.predictions?['prediction' as const]:[])]};
    if(input.mode==='list')base.next_cursor=null;
    if(!mask(settings)||input.kind==='habit'&&!settings.habits||input.kind==='prediction'&&!settings.predictions)return {...base,status:'disabled'};
    if(!existsSync(this.path))return {...base,...(input.ids?{omitted:input.ids.map(id=>({id,reason:'not_found' as const}))}:{})};
    return this.transaction((db,now)=>{
      if(input.ids) {
        const omitted:NonNullable<MemoryRead['omitted']>=[];
        for(const id of new Set(input.ids)) {
          const row=getMemoryRow(db,id);
          if(!row||row.kind==='evidence'){omitted.push({id,reason:'not_found'});continue;}
          if((row.scope&mask(settings))!==row.scope){omitted.push({id,reason:'disabled'});continue;}
          base.memories.push(memoryView(row,now));
        }
        return {...base,status:base.memories.length?'ok':omitted.some(r=>r.reason==='disabled')?'disabled':'not_found',matched_count:base.memories.length,omitted};
      }
      if(input.mode==='list' || input.count_only&&!input.topics) return this.readPage(db,now,input,settings,base,budget);
      const candidates=new Map<string,{row:MemoryRow;score:number}>();
      for(const topic of input.topics??['']) {
        const found=this.search(db,topic,settings,now,input.kind,!input.count_only);base.count_capped ||= found.capped===true||found.length>=64;
        found.forEach((row,index)=>candidates.set(row.id,{row,score:(candidates.get(row.id)?.score??0)+1/(index+1)}));
      }
      const rows=[...candidates.values()].sort((a,b)=>b.score-a.score||a.row.id.localeCompare(b.row.id)).map(value=>value.row);
      base.matched_count=rows.length;
      if(input.count_only)return {...base,status:rows.length?'ok':'no_match'};
      const seen=new Set(excluded);
      const pageBudget=budget-60;
      let remaining=pageBudget, fillingGap=false;
      const oversized: NonNullable<MemoryRead['omitted']> = [];
      for(const row of rows) {
        if(seen.has(row.id)) continue;
        const entry=memoryExcerpt(row,now,remaining,pageBudget);
        if(typeof entry==='string') {
          // A long condition must stay intact. Keep a bounded ID fallback for
          // records that cannot fit even on a fresh page, then try later hits.
          if(entry==='oversized' && oversized.length<3)
            oversized.push({id:row.id,reason:'budget_limited'});
          if(entry==='page_full')fillingGap=true;
          continue;
        }
        // When only the tail of the page is left, don't substitute a fragment
        // of a lower-ranked result for a higher-ranked hit that fits a fresh page.
        if(fillingGap && entry.record.truncated)continue;
        base.memories.push(entry.record);remaining-=entry.cost;
        if(base.memories.length>=5 || remaining<80) break;
      }
      base.status=base.memories.length?'ok':rows.length?rows.every(row=>seen.has(row.id))?'already_supplied':'budget_limited':'no_match';
      // Leave the available space to actual excerpts first. Full ID reads are
      // independent of delivery history and never use the excerpt budget.
      while(oversized.length && memoryTokens(JSON.stringify({...base,omitted:oversized}))>budget)oversized.pop();
      if(oversized.length)base.omitted=oversized;
      return base;
    },signal);
  }
  private readPage(db:DatabaseSync,now:number,input:CheckHabitInput,settings:IndividuationSettings,base:MemoryRead,budget:number):MemoryRead {
    const kind=input.kind??null,enabled=mask(settings);
    let ceiling=Number(db.prepare('SELECT COALESCE(MAX(seq),0) n FROM memory_records').get()!.n),before=ceiling+1;
    if(input.cursor) {
      try {
        const cursor=JSON.parse(Buffer.from(input.cursor,'base64url').toString('utf8'));
        if(cursor.v!==1 || cursor.kind!==kind || cursor.enabled!==enabled ||
          !Number.isSafeInteger(cursor.ceiling)||cursor.ceiling<0 ||
          !Number.isSafeInteger(cursor.before)||cursor.before<1||cursor.before>cursor.ceiling+1)throw Error('Invalid cursor');
        ceiling=cursor.ceiling;before=cursor.before;
      } catch { return {...base,status:'invalid_cursor',next_cursor:null}; }
    }
    // Stable keyset pagination: new writes do not shift later pages or repeat
    // earlier records. Category settings and active/expiry checks still apply.
    const where="kind!='evidence' AND state='active' AND (expires IS NULL OR expires>?) AND (scope & ?)=scope AND (? IS NULL OR kind=?) AND seq<=?";
    const params=[now,enabled,kind,kind,ceiling];
    const count=Number(db.prepare(`SELECT COUNT(*) n FROM memory_records WHERE ${where}`).get(...params)!.n);
    if(input.count_only)return {...base,status:count?'ok':'no_match',matched_count:count};
    const rows=db.prepare(`SELECT * FROM memory_records WHERE ${where} AND seq<? ORDER BY seq DESC LIMIT 6`).all(...params,before) as MemoryRow[];
    const continuation=(seq:number)=>Buffer.from(JSON.stringify({v:1,kind,enabled,ceiling,before:seq})).toString('base64url');
    const envelope={...base,status:'budget_limited',matched_count:count,next_cursor:continuation(before)};
    let remaining=budget-memoryTokens(JSON.stringify(envelope))-10,lastSeq=before,consumed=0;
    for(const row of rows.slice(0,5)) {
      const entry=memoryExcerpt(row,now,remaining);
      if(typeof entry==='string')break;
      base.memories.push(entry.record);remaining-=entry.cost+1;lastSeq=row.seq;consumed++;
    }
    // An oversized legacy record must not stall the scan or disappear silently.
    // Return its ID for an explicit full read, then allow the next page to advance.
    if(rows.length && !consumed)return {...base,status:'budget_limited',matched_count:count,
      omitted:[{id:rows[0]!.id,reason:'budget_limited'}],
      next_cursor:rows.length>1?continuation(rows[0]!.seq):null};
    const more=rows.length>consumed;
    return {...base,status:base.memories.length?'ok':rows.length?'budget_limited':'no_match',matched_count:count,
      next_cursor:more&&consumed>0?continuation(lastSeq):null};
  }
  async check(query:string,settings:IndividuationSettings,excluded:readonly string[]=[],budget=1000,signal?:AbortSignal) {
    return (await this.read({...(query?{topics:[query.slice(0,4000)]}:{})},settings,excluded,budget,signal)).memories;
  }
  async change(input:MemoryChange,settings:IndividuationSettings,owner:MemoryOwner,actor:'agent'|'user',user='',signal?:AbortSignal) {
    signal?.throwIfAborted();
    if(!mask(settings))return {status:'disabled'};
    if(!existsSync(this.path))return {status:'not_found'};
    return this.transaction((db,now)=>this.withReceipt(db,owner,input,now,()=>{
      const old=getMemoryRow(db,input.id);
      if(!old||old.kind==='evidence')return {status:'not_found'};
      if((old.scope&mask(settings))!==old.scope)return {status:'disabled'};
      if(old.revision!==input.revision)return {status:'conflict',reason:'Read the current revision before editing.'};
      if(!activeMemory(old,now))return {status:'rejected',reason:'Record is inactive; undo its change in settings.'};
      if(old.kind==='feedback') {
        if(actor!=='user'||input.action!=='retract')return {status:'rejected',reason:'Reply ratings can only be changed using the feedback controls.'};
        const source=metadata(old);
        if(!source.session||!source.turn||!source.feedback)return {status:'rejected',reason:'The original feedback identity is unavailable.'};
        return writeAssistantFeedback(db,now,{sessionId:source.session,turnId:source.turn,messageId:source.feedback.messageId,rating:null},undefined);
      }
      if(actor==='agent'&&old.origin==='user')return {status:'rejected',reason:'User-confirmed records can only be changed in settings.'};
      const userCorrection=Boolean(input.user_quote&&user.includes(input.user_quote));
      if(actor==='agent'&&(input.action==='confirm'||input.action!=='dispute'&&!userCorrection))return {status:'rejected',reason:'An exact quote from the current user correction is required; otherwise mark disputed.'};
      if(actor==='agent'&&old.kind==='habit'&&input.action==='dispute') {
        if(!userCorrection)return {status:'rejected',reason:'An exact current user quote is required to record a habit counterexample.'};
        const meta=metadata(old), turn=exactMemoryHash([owner.sessionId,owner.turnId]);
        const evidence=meta.habitCounterexamples??[];
        if(evidence.some(item=>item.turn===turn))return {status:'ok',id:old.id,counterexamples:evidence.length};
        if(memoryHistoryFull(db))return {status:'rejected',reason:'history_full'};
        meta.habitCounterexamples=[...evidence,{turn,quote:input.user_quote!}].slice(-2);
        const json=JSON.stringify(meta);
        db.prepare('UPDATE memory_records SET metadata=?,tokens=?,revision=revision+1 WHERE id=?')
          .run(json,memoryTokens(old.text+old.applies_when+json),old.id);
        db.exec('UPDATE memory_state SET revision=revision+1 WHERE id=1');
        const changeId=recordMemoryChange(db,[old],[old.id],'agent','Record a user counterexample to a habit',now);
        return {status:'ok',id:old.id,change_id:changeId,counterexamples:meta.habitCounterexamples.length};
      }
      if(input.replacement && (input.replacement.kind==='habit'&&!settings.habits || input.replacement.kind==='prediction'&&!settings.predictions))return {status:'disabled'};
      if(input.replacement && (memoryTokens(input.replacement.text+' '+(input.replacement.applies_when??''))>MAX_MEMORY_NOTE_TOKENS || input.replacement.expires_at&&Date.parse(input.replacement.expires_at)<=now))return {status:'rejected',reason:'Replacement is too long or already expired.'};
      if(memoryHistoryFull(db))return {status:'rejected',reason:'history_full'};
      const before=[old],ids=[old.id];let replacementId:string|undefined;
      if(input.replacement) {
        const note=input.replacement;replacementId=noteId(db,note.kind,note);
        if(replacementId===old.id)return {status:'rejected',reason:'Replacement is identical.'};
        const existing=getMemoryRow(db,replacementId);
        if(existing&&!activeMemory(existing,now))return {status:'rejected',reason:'Replacement is a retired record; review its history first.'};
        if(existing&&actor==='agent'&&existing.origin==='user')return {status:'rejected',reason:'Replacement is user-confirmed; it cannot be overwritten.'};
        if(existing)before.push(existing);
        this.insert(db,note.kind,note,note.kind==='habit'?1:2,owner,now,{session:owner.sessionId,turn:owner.turnId,user:boundedMemoryText(actor==='user'?input.reason:input.user_quote??'',240)},replacementId);
        const inserted=getMemoryRow(db,replacementId)!;
        db.prepare('UPDATE memory_records SET applies_when=?,expires=?,confirmed=?,origin=?,tokens=?,revision=revision+1 WHERE id=?')
          .run(note.applies_when??'',existing?existing.expires:note.expires_at?Date.parse(note.expires_at):note.kind==='prediction'?now+7*86400000:null,
            now,actor,memoryTokens(note.text+(note.applies_when??'')+inserted.metadata),replacementId);
        ids.push(replacementId);
      }
      if(input.action==='confirm')db.prepare("UPDATE memory_records SET origin='user',confirmed=?,updated=?,revision=revision+1 WHERE id=?").run(now,now,old.id);
      else db.prepare('UPDATE memory_records SET state=?,rejected=?,replaced_by=?,updated=?,revision=revision+1 WHERE id=?')
        .run(input.action==='supersede'?'superseded':input.action==='dispute'?'disputed':'retracted',actor==='user'||userCorrection?now:old.rejected,JSON.stringify(replacementId?[replacementId]:[]),now,old.id);
      db.exec('UPDATE memory_state SET revision=revision+1 WHERE id=1');
      const changeId=recordMemoryChange(db,before,ids,actor,input.reason,now);
      return {status:'ok',change_id:changeId,id:old.id,...(replacementId?{replacement_id:replacementId}:{})};
    }),signal);
  }
  async list(settings:IndividuationSettings,cursor=0,includeInactive=false,signal?:AbortSignal) {
    if(!existsSync(this.path)||!mask(settings))return {records:[],next_cursor:null};
    return this.transaction((db,now)=>{
      const rows=db.prepare(`SELECT * FROM memory_records WHERE kind!='evidence' AND (scope & ?)=scope AND seq>? ${includeInactive?'':"AND state='active' AND (expires IS NULL OR expires>?)"} ORDER BY seq LIMIT 21`)
        .all(mask(settings),cursor,...(includeInactive?[]:[now])) as MemoryRow[];
      return {records:rows.slice(0,20).map(row=>memoryView(row,now)),next_cursor:rows.length>20?rows[19]!.seq:null};
    },signal);
  }
  async history(settings:IndividuationSettings,cursor=0,signal?:AbortSignal) {
    if(!existsSync(this.path)||!mask(settings))return {changes:[],next_cursor:null};
    return this.transaction((db,now)=>{
      const rows=db.prepare('SELECT * FROM memory_changes WHERE (?=0 OR seq<?) ORDER BY seq DESC LIMIT 21').all(cursor,cursor) as MemoryJournalRow[];
      let bytes=0;const page:MemoryJournalRow[]=[];
      for(const row of rows.slice(0,20)) {
        const size=Buffer.byteLength(row.before_rows)+Buffer.byteLength(row.after_rows);
        if(page.length&&bytes+size>512*1024)break;
        page.push(row);bytes+=size;
      }
      const changes=page.flatMap(row=>{
        const before=JSON.parse(row.before_rows) as MemoryRow[],after=JSON.parse(row.after_rows) as MemoryRow[];
        if([...before,...after].some(record=>(record.scope&mask(settings))!==record.scope))return [];
        return [{id:row.id,created_at:row.created,actor:row.actor,reason:row.reason,before:before.map(r=>memoryView(r,now)),
          after:after.map(r=>memoryView(r,now)),undo_of:row.undo_of,can_undo:canUndoMemoryChange(db,row)}];
      });
      return {changes,next_cursor:rows.length>page.length?page.at(-1)!.seq:null};
    },signal);
  }
  async undo(changeId:string,settings:IndividuationSettings,owner:MemoryOwner,signal?:AbortSignal) {
    if(!existsSync(this.path))return {status:'not_found'};
    return this.transaction((db,now)=>this.withReceipt(db,owner,{undo:changeId},now,()=>{
      const event=db.prepare('SELECT * FROM memory_changes WHERE id=?').get(changeId) as MemoryJournalRow|undefined;
      if(!event)return {status:'not_found'};
      if((JSON.parse(event.after_rows) as MemoryRow[]).some(row=>(row.scope&mask(settings))!==row.scope))return {status:'disabled'};
      return undoMemoryChange(db,changeId,now);
    }),signal);
  }
  async purgeHistory(settings:IndividuationSettings,signal?:AbortSignal) {
    if(!existsSync(this.path))return emptyStatus();
    return this.transaction((db,now)=>{
      // Explicit user maintenance only. Keep ID tombstones so retired text cannot be re-added silently.
      db.prepare("UPDATE memory_records SET text='',applies_when='',metadata='{}',tokens=0,revision=revision+1 WHERE (state!='active' OR (expires IS NOT NULL AND expires<=?)) AND (scope & ?)=scope").run(now,mask(settings));
      db.exec("DELETE FROM memory_terms WHERE record_id IN (SELECT id FROM memory_records WHERE text='')");
      for(const event of db.prepare('SELECT * FROM memory_changes').all() as MemoryJournalRow[]) {
        if([...(JSON.parse(event.before_rows) as MemoryRow[]),...(JSON.parse(event.after_rows) as MemoryRow[])].every(row=>(row.scope&mask(settings))===row.scope)) {
          db.prepare('DELETE FROM memory_changes WHERE id=?').run(event.id);db.prepare('DELETE FROM memory_change_reviews WHERE change_id=?').run(event.id);
        }
      }
      db.exec('DELETE FROM memory_receipts; UPDATE memory_state SET revision=revision+1 WHERE id=1');
      if(!memoryHistoryFull(db))db.prepare("UPDATE memory_state SET last_error=NULL WHERE id=1 AND instr(last_error,'reason=history_full')>0").run();
      return this.readStatus(db,settings,now);
    },signal);
  }
  async changedReferences(versions:Map<string,number>,settings:IndividuationSettings,signal?:AbortSignal) {
    if(!versions.size||!existsSync(this.path)||!mask(settings))return [];
    return this.transaction((db,now)=>[...versions].flatMap(([id,revision])=>{
      const row=getMemoryRow(db,id);
      // Expiry must invalidate a previously active reference even without a database write.
      const version=row&&!activeMemory(row,now)&&row.state==='active'?-row.revision:row?.revision;
      if (!row || (row.scope&mask(settings))!==row.scope || version===revision) return [];
      const {state, replaced_by, habit_basis} = memoryView(row, now);
      return [{id,revision:version!,state,replaced_by,...(state==='active' && habit_basis ? {habit_basis} : {})}];
    }).slice(0,20),signal);
  }
  /** Explicit evaluation intake only; ordinary conversation recall never collects evidence. */
  async observe(text:string,settings:IndividuationSettings,owner:MemoryOwner,signal?:AbortSignal) {
    if(!settings.predictions || !text.trim()) return;
    await this.transaction((db,now)=>{
      const total=db.prepare("SELECT COUNT(*) count FROM memory_records WHERE kind='evidence' AND state='active' AND (expires IS NULL OR expires>?)").get(now)!;
      if(Number(total.count)>=MAX_ACTIVE_EVIDENCE_RECORDS)return;
      const relevant=this.search(db,text,settings).filter(isForecast);
      const recent=db.prepare("SELECT * FROM memory_records WHERE kind IN ('note','prediction') AND state='active' AND (expires IS NULL OR expires>?) AND (scope & 2)=2 AND (scope & ?)=scope ORDER BY updated DESC LIMIT 8").all(now,mask(settings)) as MemoryRow[];
      relevant.push(...recent.filter(row=>metadata(row).session===owner.sessionId).slice(0,2));
      const related=[...new Set(relevant.filter(row=>metadata(row).turn!==owner.turnId).map(row=>row.id))].slice(0,5);
      if(!related.length) return;
      this.insert(db,'evidence',{text:boundedMemoryText(text,600)},2,owner,now,{related,session:owner.sessionId,turn:owner.turnId},`evidence_${memoryHash(`${owner.sessionId}:${owner.turnId}:${text}`)}`);
    },signal);
  }
  async status(settings:IndividuationSettings,signal?:AbortSignal):Promise<PersonalizationStatus> {
    if(!existsSync(this.path)) return emptyStatus();
    return this.transaction((db,now)=>this.readStatus(db,settings,now),signal);
  }
  async maintain(settings:IndividuationSettings,signal?:AbortSignal):Promise<PersonalizationStatus> {
    signal?.throwIfAborted();
    if(!existsSync(this.path))return emptyStatus();
    return this.transaction((db,now)=>{
      const state=db.prepare('SELECT lease,lease_until FROM memory_state WHERE id=1').get()!;
      // Do not invalidate a manual model job's frozen sources. Expiry itself is
      // already enforced in every active read, without rewriting durable preferences.
      if(mask(settings)&&!(state.lease&&Number(state.lease_until)>now)){
        if(settings.habits)this.retireDisputedHabits(db,now);
        this.archiveReviewedEvidence(db,settings,now,'maintenance');
      }
      return this.readStatus(db,settings,now);
    },signal);
  }
  private readStatus(db:DatabaseSync,settings:IndividuationSettings,now:number):PersonalizationStatus {
    const state=db.prepare('SELECT * FROM memory_state WHERE id=1').get()!;
    const records=db.prepare("SELECT kind,COUNT(*) count,COALESCE(SUM(tokens),0) tokens FROM memory_records WHERE state='active' AND (expires IS NULL OR expires>?) AND (scope & ?)=scope GROUP BY kind").all(now,mask(settings));
    const count=(kind:string)=>Number(records.find(row=>row.kind===kind)?.count??0);
    const recallable=records.filter(row=>row.kind!=='evidence');
    return {estimatedTokens:recallable.reduce((n,r)=>n+Number(r.tokens),0),records:recallable.reduce((n,r)=>n+Number(r.count),0),
      habitTokens:Number(records.find(row=>row.kind==='habit')?.tokens??0),eventTokens:recallable.filter(row=>row.kind!=='habit').reduce((n,r)=>n+Number(r.tokens),0),
      evidenceRecords:count('evidence'),evidenceTokens:Number(records.find(row=>row.kind==='evidence')?.tokens??0),
      habits:count('habit'),predictions:count('prediction'),notes:count('note'),feedback:count('feedback'),hits:Number(state.hits),misses:Number(state.misses),
      running:Boolean(state.lease && Number(state.lease_until)>now),lastSummaryAt:state.last_summary as number|null,lastError:state.last_error as string|null,
      inactiveRecords:Number(db.prepare("SELECT COUNT(*) count FROM memory_records WHERE kind!='evidence' AND (state!='active' OR expires<=?) AND (scope & ?)=scope").get(now,mask(settings))!.count),
      historyChanges:Number(db.prepare('SELECT COUNT(*) count FROM memory_changes').get()!.count)};
  }
  private stageRows(db:DatabaseSync,settings:IndividuationSettings,stage:MemoryStage,now:number):MemoryRow[] {
    return db.prepare("SELECT * FROM memory_records WHERE state='active' AND origin!='user' AND (expires IS NULL OR expires>?) AND (scope & ?)=scope AND (kind='habit')=? ORDER BY seq")
      .all(now,mask(settings),stage==='habits'?1:0) as MemoryRow[];
  }
  private retireDisputedHabits(db:DatabaseSync,now:number) {
    const rows=db.prepare(`SELECT * FROM memory_records WHERE kind='habit' AND state='active' AND origin!='user'
      AND (expires IS NULL OR expires>?) AND COALESCE(confirmed,created)<=?
      AND json_array_length(metadata,'$.habitCounterexamples')>=2 ORDER BY seq LIMIT 20`).all(now,now-counterexampleAge) as MemoryRow[];
    if(!rows.length)return;
    const after=rows.map(row=>({...row,state:'disputed',updated:now,rejected:now,revision:row.revision+1}));
    if(memoryHistoryFull(db,Buffer.byteLength(JSON.stringify(rows))+Buffer.byteLength(JSON.stringify(after))))return;
    for(const row of rows) db.prepare("UPDATE memory_records SET state='disputed',updated=?,rejected=?,revision=revision+1 WHERE id=?").run(now,now,row.id);
    recordMemoryChange(db,rows,rows.map(row=>row.id),'maintenance',AUTOMATIC_HABIT_RETIREMENT,now);
    db.exec('UPDATE memory_state SET revision=revision+1 WHERE id=1');
  }

  async beginAutomaticHabits(settings:IndividuationSettings,select:(rows:MemoryRow[])=>Array<[string,string]>,signal:AbortSignal):Promise<MemorySnapshot|null> {
    if(!settings.habits||!existsSync(this.path))return null;
    return this.transaction((db,now)=>{
      const state=db.prepare('SELECT lease,lease_until FROM memory_state WHERE id=1').get()!;
      if(state.lease&&Number(state.lease_until)>now)return null;
      const previous=db.prepare('SELECT started,fingerprint FROM memory_automatic_habits WHERE id=1').get();
      if(previous&&now-Number(previous.started)<dayMs)return null;
      const rows=this.stageRows(db,settings,'habits',now).filter(row=>{
        const meta=metadata(row);
        return !meta.automaticMergeExcluded&&!meta.habitCounterexamples?.length;
      });
      if(rows.reduce((sum,row)=>sum+row.tokens,0)<settings.habitTokenThreshold)return null;
      if(memoryHistoryFull(db)){
        db.prepare("UPDATE memory_state SET last_error='memory_summary_invalid_summary: stage=habits, reason=history_full.' WHERE id=1").run();
        return null;
      }
      const automaticPairs=select(rows);
      if(!automaticPairs.length)return null;
      const ids=new Set(automaticPairs.flat()),records=rows.filter(row=>ids.has(row.id));
      const fingerprint=exactMemoryHash(automaticPairs.map(pair=>[...pair].sort()).sort());
      if(previous?.fingerprint===fingerprint)return null;
      const lease=randomUUID();
      db.prepare('UPDATE memory_state SET lease=?,lease_until=? WHERE id=1').run(lease,now+180_000);
      db.prepare('INSERT OR REPLACE INTO memory_automatic_habits VALUES(1,?,?)').run(now,fingerprint);
      return {lease,stage:'habits',records,tokens:records.reduce((sum,row)=>sum+row.tokens,0),fingerprint,retryKey:'automatic-habits',automaticPairs};
    },signal);
  }
  async releaseAutomaticHabits(snapshot:MemorySnapshot) {
    await this.transaction(db=>{
      if(db.prepare('UPDATE memory_state SET lease=NULL,lease_until=0 WHERE id=1 AND lease=?').run(snapshot.lease).changes)
        db.prepare('DELETE FROM memory_automatic_habits WHERE id=1 AND fingerprint=?').run(snapshot.fingerprint);
    });
  }
  /** No live forecast can use these observations. Archive, retaining the exact originals and undo. */
  private archiveReviewedEvidence(db:DatabaseSync,settings:IndividuationSettings,now:number,actor='summary') {
    if(!db.prepare("SELECT 1 FROM memory_records WHERE kind='evidence' AND state='active' AND (expires IS NULL OR expires>?) AND (scope & ?)=scope LIMIT 1").get(now,mask(settings)))return;
    const rows=this.stageRows(db,settings,'events',now), candidates=memoryReviewCandidates(rows);
    const orphaned=rows.filter(row=>row.kind==='evidence'&&(candidates.get(row.id)??[]).every(prediction=>
      db.prepare('SELECT 1 FROM memory_reviews WHERE id=?').get(memoryHash(`${prediction}:${row.id}`)))).slice(0,128);
    if(!orphaned.length)return;
    const after=orphaned.map(row=>({...row,state:'consolidated',updated:now,revision:row.revision+1}));
    // Keeping old evidence is safe: it has a separate quota and never blocks recall
    // or new memories. Housekeeping must not fail just because undo history is full.
    if(memoryHistoryFull(db,Buffer.byteLength(JSON.stringify(orphaned))+Buffer.byteLength(JSON.stringify(after))))return;
    for(const row of orphaned)db.prepare("UPDATE memory_records SET state='consolidated',updated=?,revision=revision+1 WHERE id=?").run(now,row.id);
    recordMemoryChange(db,orphaned,orphaned.map(row=>row.id),actor,'Archive evidence with no pending forecast review',now);
    db.exec('UPDATE memory_state SET revision=revision+1 WHERE id=1');
  }
  async begin(settings:IndividuationSettings,stage:MemoryStage,manual:boolean,signal?:AbortSignal,retryKey=''):Promise<MemorySnapshot|null> {
    if(!mask(settings) || !existsSync(this.path)) return null;
    return this.transaction((db,now)=>{
      const state=db.prepare('SELECT * FROM memory_state WHERE id=1').get()!;
      if(state.lease && Number(state.lease_until)>now) return null;
      const status=this.readStatus(db,settings,now);
      const tokens=stage==='events'?status.eventTokens+(status.evidenceTokens??0):status.habitTokens;
      const threshold=stage==='events'?settings.eventTokenThreshold:settings.habitTokenThreshold;
      if(!tokens || !manual&&tokens<threshold) return null;
      if(stage==='events')this.archiveReviewedEvidence(db,settings,now);
      const rows=this.stageRows(db,settings,stage,now);
      if(!rows.length)return null;
      // Freeze ownership once. Maintenance partitions this snapshot without holding a SQL transaction.
      const fingerprint=stageFingerprint(stage,retryKey,rows);
      if(!manual) {
        const failed=db.prepare('SELECT retry_after FROM memory_summary_attempts WHERE fingerprint=?').get(fingerprint);
        if(failed&&(failed.retry_after===null||Number(failed.retry_after)>now))return null;
      }
      const lease=randomUUID(); db.prepare('UPDATE memory_state SET lease=?,lease_until=? WHERE id=1').run(lease,now+180_000);
      return {lease,stage,records:rows,tokens:rows.reduce((n,row)=>n+row.tokens,0),fingerprint,retryKey,
        reviewedPairs:db.prepare('SELECT id FROM memory_reviews').all().map(row=>String(row.id))};
    },signal);
  }
  async apply(snapshot:MemorySnapshot,summary:MemorySummary,settings:IndividuationSettings,signal?:AbortSignal,
    options:{partial?:boolean;keepLease?:boolean;reductionCredit?:number}={}) {
    return this.transaction((db,now)=>{
      const state=db.prepare('SELECT * FROM memory_state WHERE id=1').get()!;
      if(state.lease!==snapshot.lease||Number(state.lease_until)<=now) throw Object.assign(new Error('Memory summary was superseded or expired; original records were retained.'),{code:'memory_snapshot_changed'});
      if(snapshot.records.some(row=>!activeMemory(row,now)))throw Object.assign(new Error('Memory expired while summarizing; original records were retained.'),{code:'memory_snapshot_changed'});
      const originals=new Map(snapshot.records.map(r=>[r.id,r]));
      const usedAutomaticSources=new Set<string>();
      const unchangedStage=this.stageRows(db,settings,snapshot.stage,now).every(row=>originals.get(row.id)?.revision===row.revision);
      if(snapshot.stage==='habits'&&(summary.predictions.length||summary.reviews.length))throw new MemorySummaryValidationError('disabled_category','Habit compaction cannot create or review predictions.');
      if(memoryHistoryFull(db))throw new MemorySummaryValidationError('history_full','Memory history is full; original records were retained.');
      const historyBefore=new Map<string,MemoryRow>(),affected=new Set<string>();
      const rejected:MemorySummaryRejection[]=[];
      const reject=(error:unknown,kind:MemorySummaryRejection['kind'],index:number,sources:string[])=>{
        if(!options.partial||!(error instanceof MemorySummaryValidationError))throw error;
        rejected.push({kind,index,reason:error.reason+(error.detail?`/${error.detail}`:''),sources});
      };
      const remember=(row:MemoryRow)=>{if(!historyBefore.has(row.id))historyBefore.set(row.id,row);affected.add(row.id);};
      const reviewPairs=new Set<string>();
      const seenPairs=new Set<string>(),duplicatePairs=new Set<string>();
      for(const review of summary.reviews){const pair=`${review.prediction}:${review.evidence}`;if(seenPairs.has(pair))duplicatePairs.add(pair);seenPairs.add(pair);}
      const allowedPairs=new Set(snapshot.reviewPairs?.map(([prediction,evidence])=>`${prediction}:${evidence}`));
      const validReviews=summary.reviews.filter((review,index)=>{try{
        const pair=`${review.prediction}:${review.evidence}`;
        // An unknown result asserts nothing. Invalid locators must not create a review
        // or turn an otherwise valid batch into a retry for a non-assertion.
        if(options.partial&&review.outcome==='unknown'&&snapshot.reviewPairs&&!allowedPairs.has(pair))return false;
        if(duplicatePairs.has(pair)||reviewPairs.has(pair)) throw new MemorySummaryValidationError('invalid_review','Prediction review is duplicated.','duplicate_pair');
        reviewPairs.add(pair);
        const prediction=originals.get(review.prediction),evidence=originals.get(review.evidence);
        const issue=reviewIssue(prediction,evidence);
        if(issue) throw new MemorySummaryValidationError('invalid_review','Prediction review has no eligible subsequent user evidence.',issue);
        if(snapshot.reviewPairs&&!allowedPairs.has(pair))throw new MemorySummaryValidationError('invalid_review','Review is outside this batch.','outside_batch');
        if(options.partial&&review.outcome!=='unknown'&&(!review.quote?.trim()||!evidence!.text.includes(review.quote.trim())))
          throw new MemorySummaryValidationError('invalid_review','A scored review needs an exact quote from this user evidence.','missing_quote');
        return true;
      }catch(error){reject(error,'review',index,[review.prediction,review.evidence]);return false;}
      });
      // A concurrent repeat changes revision. Retry later instead of losing evidence or merging twice.
      if(snapshot.records.some(row=>Number(db.prepare('SELECT revision FROM memory_records WHERE id=?').get(row.id)?.revision)!==row.revision)) throw Object.assign(new Error('Memory changed while summarizing; original records were retained.'),{code:'memory_snapshot_changed'});
      // New dependent evidence requires a fresh complete event snapshot. Unrelated writes
      // may proceed, but must not cause originals and their replacements to coexist.
      if(!options.partial&&snapshot.stage==='events'&&(db.prepare("SELECT * FROM memory_records WHERE kind='evidence' AND state='active' AND (expires IS NULL OR expires>?)").all(now) as MemoryRow[])
        .some(row=>!originals.has(row.id)&&(metadata(row).related??[]).some(id=>originals.has(id))))
        throw Object.assign(new Error('New evidence arrived while summarizing; original records were retained.'),{code:'memory_snapshot_changed'});
      const before=consolidationTokens(this.readStatus(db,settings,now));
      // Savings from this job's review may fund a supported habit in its later
      // consolidation task. The combined active view still cannot grow.
      const ceiling=before+Math.max(0,options.reductionCredit??0);
      const hits=new Map<string,number>(),misses=new Map<string,number>(),reviewIds:string[]=[];
      const newReviews:MemorySummary['reviews']=[];
      for(const review of validReviews) {
        const reviewId=memoryHash(`${review.prediction}:${review.evidence}`);
        const evidence=originals.get(review.evidence)!,meta=metadata(evidence);
        const turnKey=meta.session&&meta.turn?memoryHash(`${meta.session}:${meta.turn}`):evidence.id;
        const counted=db.prepare('SELECT 1 FROM memory_reviews WHERE prediction=? AND turn_key=? AND outcome=?').get(review.prediction,turnKey,review.outcome);
        const saved=db.prepare('INSERT OR IGNORE INTO memory_reviews(id,outcome,reason,updated,prediction,evidence,turn_key) VALUES(?,?,?,?,?,?,?)')
          .run(reviewId,review.outcome,review.reason,now,review.prediction,review.evidence,turnKey);
        if(saved.changes) {
          reviewIds.push(reviewId);
          if(counted||review.outcome==='unknown')continue;
          newReviews.push(review);
          const totals=review.outcome==='hit'?hits:misses;totals.set(review.prediction,(totals.get(review.prediction)??0)+1);
          db.exec(`UPDATE memory_state SET ${review.outcome==='hit'?'hits':'misses'}=${review.outcome==='hit'?'hits':'misses'}+1 WHERE id=1`);
        }
      }
      // Omitted eligible outcomes are explicitly unknown, never misses. An invalid review
      // leaves the remaining pairs pending rather than treating malformed work as completed.
      const rejectedPairs=new Set(rejected.filter(item=>item.kind==='review').map(item=>item.sources.join(':')));
      if(snapshot.reviewPairs)for(const [prediction,evidence] of snapshot.reviewPairs){
        if(rejectedPairs.has(`${prediction}:${evidence}`))continue;
        const id=memoryHash(`${prediction}:${evidence}`);
        if(db.prepare('INSERT OR IGNORE INTO memory_reviews(id,outcome,reason,updated,prediction,evidence) VALUES(?,?,?,?,?,?)')
          .run(id,'unknown','No explicit confirmation or rejection.',now,prediction,evidence).changes)reviewIds.push(id);
      }
      for(const row of snapshot.records)if(hits.has(row.id)||misses.has(row.id)){
        remember(row);
        db.prepare('UPDATE memory_records SET hits=hits+?,misses=misses+?,updated=?,revision=revision+1 WHERE id=?')
          .run(hits.get(row.id)??0,misses.get(row.id)??0,now,row.id);
      }
      const activeEvents=this.stageRows(db,settings,'events',now),candidates=memoryReviewCandidates(activeEvents);
      const pendingPredictions=new Set<string>();
      for(const [evidence,predictions] of candidates)for(const prediction of predictions)
        if(!db.prepare('SELECT 1 FROM memory_reviews WHERE id=?').get(memoryHash(`${prediction}:${evidence}`)))pendingPredictions.add(prediction);
      for(const row of snapshot.records)if(row.kind==='evidence'&&(candidates.get(row.id)??[]).every(prediction=>
        db.prepare('SELECT 1 FROM memory_reviews WHERE id=?').get(memoryHash(`${prediction}:${row.id}`)))){
        remember(row);db.prepare("UPDATE memory_records SET state='consolidated',updated=?,revision=revision+1 WHERE id=?").run(now,row.id);
      }
      for(const [kind,items] of [['habit',summary.habits],['prediction',summary.predictions]] as const) for(const [index,item] of items.entries()) {
        const priorHistory=new Map(historyBefore),priorAffected=new Set(affected);
        db.exec('SAVEPOINT memory_item');
        try {
        if(!item.sources.length || new Set(item.sources).size!==item.sources.length || item.sources.some(id=>!originals.has(id)))
          throw new MemorySummaryValidationError('unsupported_sources','Summary contains unsupported sources.');
        if(kind==='habit'&&!settings.habits || kind==='prediction'&&!settings.predictions) throw new MemorySummaryValidationError('disabled_category','Summary attempted to write a disabled category.');
        const sourceRows=item.sources.map(id=>originals.get(id)!);
        const automaticTarget=snapshot.automaticPairs&&sourceRows.find(row=>row.text===item.text&&row.applies_when===(item.applies_when??''));
        if(snapshot.automaticPairs&&(!automaticTarget||item.expires_at!==undefined||sourceRows.length!==2||sourceRows.some(row=>row.origin==='user'||
          row.applies_when!==automaticTarget.applies_when||row.expires!==automaticTarget.expires||usedAutomaticSources.has(row.id))||
          !snapshot.automaticPairs.some(pair=>pair.every(id=>item.sources.includes(id)))))
          throw new MemorySummaryValidationError('unsupported_sources','Automatic habit merges must keep one original of a supplied equivalent pair.');
        const newOutcomes=(outcome:'hit'|'miss')=>new Set(newReviews.filter(review=>review.outcome===outcome&&item.sources.includes(review.prediction)).map(review=>{
          const meta=metadata(originals.get(review.evidence)!);return meta.session&&meta.turn?`${meta.session}:${meta.turn}`:review.evidence;
        })).size;
        // Shared sources may have already been merged; do not multiply their old counts.
        const inheritedHits=Math.max(0,...sourceRows.map(row=>row.hits))+newOutcomes('hit');
        const inheritedMisses=Math.max(0,...sourceRows.map(row=>row.misses))+newOutcomes('miss');
        const feedbackSources=sourceRows.filter(row=>row.kind==='feedback');
        const feedbackTurns=new Set(feedbackSources.map(row=>JSON.stringify([metadata(row).session,metadata(row).turn])));
        const feedbackOnly=feedbackSources.length===sourceRows.length;
        if(feedbackSources.length&&(!feedbackOnly||kind!=='habit'||feedbackTurns.size<2))
          throw new MemorySummaryValidationError('unsupported_promotion','A feedback habit needs distinct rated turns; ratings do not validate forecasts.');
        if(snapshot.stage==='events'&&kind==='habit'&&inheritedHits<2&&!(feedbackOnly&&feedbackTurns.size>=2))
          throw new MemorySummaryValidationError('unsupported_promotion','Promoting a forecast requires repeated verified user evidence.');
        if(options.partial&&sourceRows.some(row=>isForecast(row)&&pendingPredictions.has(row.id)))
          throw new MemorySummaryValidationError('unsupported_sources','The forecast has pending evidence; retain it until that evidence is reviewed.','pending_evidence');
        if(kind==='prediction'&&!sourceRows.some(isForecast))throw new MemorySummaryValidationError('unsupported_sources','A retained forecast needs a forecast source.');
        if(memoryTokens(item.text+' '+(item.applies_when??''))>MAX_MEMORY_NOTE_TOKENS)throw new MemorySummaryValidationError('note_too_long','Consolidated memory is too long.');
        if(sourceRows.some(row=>row.applies_when)&&!item.applies_when)throw new MemorySummaryValidationError('condition_lost','Summary dropped an explicit applicability condition.');
        const inheritedExpiry=sourceRows.filter(row=>row.expires!==null).map(row=>row.expires!);
        const requestedExpiry=item.expires_at?Date.parse(item.expires_at):kind==='prediction'?now+7*86400000:null;
        const expiryLimits=[...inheritedExpiry,...(requestedExpiry===null?[]:[requestedExpiry])];
        const expires=expiryLimits.length?Math.min(...expiryLimits):null;
        if(expires!==null&&expires<=now)throw new MemorySummaryValidationError('expired_output','Summary returned an expired record.');
        const id=automaticTarget?.id??noteId(db,kind,item.expires_at?{...item,expires_at:new Date(expires!).toISOString()}:item),previous=getMemoryRow(db,id);
        // Changed ratings can establish the same preference again using fresh, independent evidence.
        // Explicitly retracted or disputed memories without this marker remain protected.
        const renewedFeedback=Boolean(feedbackOnly&&previous?.origin==='summary'&&
          ['disputed','consolidated'].includes(previous.state)&&metadata(previous).feedbackInvalidated);
        if(previous&&!activeMemory(previous,now)&&!originals.has(id)&&!renewedFeedback)throw new MemorySummaryValidationError('retired_source','Summary attempted to resurrect a retired record.');
        // Only explicitly replaced sources leave the active view. Omission never erases a preference.
        for(const source of sourceRows)if(source.kind!=='evidence'&&source.origin!=='user'){
          remember(source);db.prepare("UPDATE memory_records SET state='consolidated',updated=?,revision=revision+1 WHERE id=?").run(now,source.id);
        }
        if(renewedFeedback)for(const row of db.prepare("SELECT * FROM memory_records WHERE replaced_by!='[]'").all() as MemoryRow[]) {
          const replacements=JSON.parse(row.replaced_by) as string[];
          if(item.sources.includes(row.id)||!replacements.includes(id))continue;
          if(!historyBefore.has(row.id))historyBefore.set(row.id,row);
          affected.add(row.id);
          db.prepare('UPDATE memory_records SET replaced_by=?,updated=?,revision=revision+1 WHERE id=?')
            .run(JSON.stringify(replacements.filter(replacement=>replacement!==id)),now,row.id);
        }
        for(const source of sourceRows)if(source.id!==id && getMemoryRow(db,source.id)?.state==='consolidated') {
          const replaced=new Set(JSON.parse(getMemoryRow(db,source.id)!.replaced_by) as string[]);replaced.add(id);
          db.prepare('UPDATE memory_records SET replaced_by=? WHERE id=?').run(JSON.stringify([...replaced]),source.id);
        }
        if(previous?.origin==='user')throw new MemorySummaryValidationError('unsupported_sources','Pinned memory cannot be replaced.');
        if(previous&&!historyBefore.has(id))historyBefore.set(id,previous);
        const lineage=[...new Set([...item.sources.filter(source=>source!==id),...(previous&&!renewedFeedback?metadata(previous).sources??[]:[])])].slice(0,100);
        // Direct ratings are already in lineage. Preserve their support across
        // merges without fabricating a forecast hit or a confirmation date.
        const feedbackSupported = kind==='habit' && !feedbackOnly &&
          sourceRows.some(row => row.kind==='habit' && hasFeedbackSupport(row));
        const meta={...(previous&&!renewedFeedback?metadata(previous):{}),sources:lineage,
          ...(feedbackSupported ? {feedbackSupported:true} : {})};
        const saved=this.insert(db,kind,item,kind==='habit'?1:2,{sessionId:'memory-summary',turnId:snapshot.lease},now,meta,id);
        affected.add(id);
        const firstSeen=Math.min(...sourceRows.map(row=>row.created),previous?.created??now);
        const confirmed=sourceRows.flatMap(row=>row.confirmed===null?[]:[row.confirmed]);
        const rejected=sourceRows.flatMap(row=>row.rejected===null?[]:[row.rejected]);
        for(const review of validReviews.filter(review=>review.outcome!=='unknown'&&item.sources.includes(review.prediction))) {
          const time=originals.get(review.evidence)!.created;
          (review.outcome==='hit'?confirmed:rejected).push(time);
        }
        db.prepare("UPDATE memory_records SET state='active',origin='summary',applies_when=?,expires=?,created=?,confirmed=?,rejected=?,replaced_by='[]',tokens=?,metadata=?,revision=revision+1 WHERE id=?")
          .run(item.applies_when??'',expires,firstSeen,confirmed.length?Math.max(...confirmed):null,rejected.length?Math.max(...rejected):null,memoryTokens(item.text+(item.applies_when??'')+JSON.stringify(meta)),JSON.stringify(meta),id);
        // The global review ledger is exact; inherited per-record support is conservative.
        db.prepare('UPDATE memory_records SET observations=?,hits=?,misses=? WHERE id=?').run(Math.min(100,Math.max(previous?.observations??0,sourceRows.reduce((n,r)=>n+r.observations,0))),
          Math.max(previous?.hits??0,inheritedHits),Math.max(previous?.misses??0,inheritedMisses),saved.id);
        if(consolidationTokens(this.readStatus(db,settings,now))>ceiling)
          throw new MemorySummaryValidationError('insufficient_reduction','Summary increased active memory; original records were retained.');
        db.exec('RELEASE memory_item');
        if(automaticTarget)for(const source of item.sources)usedAutomaticSources.add(source);
        }catch(error){
          db.exec('ROLLBACK TO memory_item; RELEASE memory_item');
          historyBefore.clear();for(const [id,row] of priorHistory)historyBefore.set(id,row);
          affected.clear();for(const id of priorAffected)affected.add(id);
          reject(error,kind,index,item.sources);
        }
      }
      // Compare the committed active view, including conditions, provenance and promoted
      // habits. Throwing here rolls back notes, review counts and history together.
      if(consolidationTokens(this.readStatus(db,settings,now))>ceiling)
        throw new MemorySummaryValidationError('insufficient_reduction','Summary increased active memory; original records were retained.');
      const changeId=affected.size||reviewIds.length?recordMemoryChange(db,[...historyBefore.values()],affected,
        snapshot.automaticPairs?'maintenance':'summary',snapshot.automaticPairs?AUTOMATIC_HABIT_MERGE:'Consolidate memory',now,
        {hits:[...hits.values()].reduce((a,b)=>a+b,0),misses:[...misses.values()].reduce((a,b)=>a+b,0)}):null;
      for(const id of reviewIds)db.prepare('INSERT INTO memory_change_reviews VALUES(?,?)').run(changeId,id);
      db.exec('UPDATE memory_state SET revision=revision+1 WHERE id=1');
      db.prepare(`UPDATE memory_state SET ${options.keepLease?'':'lease=NULL,lease_until=0,'}retry_after=0,last_summary=?,last_error=NULL WHERE id=1`).run(now);
      if(unchangedStage&&!options.keepLease) {
        const fingerprint=stageFingerprint(snapshot.stage,snapshot.retryKey,this.stageRows(db,settings,snapshot.stage,now));
        db.prepare('INSERT OR REPLACE INTO memory_summary_attempts VALUES(?,?,NULL,?)').run(fingerprint,'completed',now);
        db.exec('DELETE FROM memory_summary_attempts WHERE fingerprint NOT IN (SELECT fingerprint FROM memory_summary_attempts ORDER BY updated DESC LIMIT 256)');
      }
      const status=this.readStatus(db,settings,now);
      return {...status,rejected,reducedTokens:before-consolidationTokens(status),changedRecords:[...affected].map(id=>getMemoryRow(db,id)!),reviewedPairs:reviewIds};
    },signal);
  }
  async finish(snapshot:MemorySnapshot,settings:IndividuationSettings,rejected=0,signal?:AbortSignal) {
    return this.transaction((db,now)=>{
      const state=db.prepare('SELECT lease,lease_until FROM memory_state WHERE id=1').get()!;
      if(state.lease!==snapshot.lease||Number(state.lease_until)<=now)throw Object.assign(new Error('Memory lease expired.'),{code:'memory_snapshot_changed'});
      const message=rejected?`memory_summary_partial: stage=${snapshot.stage}, rejected=${rejected}. Valid independent results were saved; rejected sources were retained.`:null;
      db.prepare('UPDATE memory_state SET lease=NULL,lease_until=0,retry_after=0,last_error=? WHERE id=1').run(message);
      const rows=this.stageRows(db,settings,snapshot.stage,now),known=new Map(snapshot.records.map(row=>[row.id,row.revision]));
      // New or edited records must remain eligible for the next run.
      if(rows.every(row=>known.get(row.id)===row.revision)){
        db.prepare('INSERT OR REPLACE INTO memory_summary_attempts VALUES(?,?,NULL,?)')
          .run(stageFingerprint(snapshot.stage,snapshot.retryKey,rows),rejected?'partial':'completed',now);
      }
      return this.readStatus(db,settings,now);
    },signal);
  }
  async renewLease(lease:string,signal?:AbortSignal):Promise<boolean> {
    return this.transaction((db,now)=>Boolean(db.prepare('UPDATE memory_state SET lease_until=? WHERE id=1 AND lease=? AND lease_until>?')
      .run(now+180_000,lease,now).changes),signal);
  }
  /** Protect a source snapshot across model work and its atomic commit. Model
   * retries/deadlines belong to Runtime; this lease only fences database writers. */
  async withSnapshot<T>(snapshot:MemorySnapshot,signal:AbortSignal,work:(signal:AbortSignal)=>Promise<T>):Promise<T> {
    const controller=new AbortController(),combined=AbortSignal.any([signal,controller.signal]);
    let timer:ReturnType<typeof setTimeout>|undefined,closed=false,leaseError:Error|undefined;
    const lost=(reason:string)=>{
      if(closed||combined.aborted)return;
      leaseError=Object.assign(new Error('Memory source snapshot is no longer owned by this task.'),{code:'memory_snapshot_changed',reason});
      controller.abort(leaseError);
    };
    const renew=()=>{
      timer=setTimeout(()=>{void this.renewLease(snapshot.lease,combined).then(active=>{
        if(closed||combined.aborted)return;
        if(active)renew();else lost('lease_expired');
      },()=>lost('lease_renewal'));},30_000);
      timer.unref?.();
    };
    renew();
    try {const value=await work(combined);if(leaseError)throw leaseError;return value;}
    catch(error){throw signal.aborted?error:leaseError??error;}
    finally {closed=true;clearTimeout(timer);}
  }
  async fail(lease:string,message:string,failure?:{fingerprint?:string;code:string;retryable:boolean;stage?:MemoryStage;settings?:IndividuationSettings;retryKey?:string}) {
    await this.transaction((db,now)=>{
      const updated=db.prepare('UPDATE memory_state SET lease=NULL,lease_until=0,retry_after=?,last_error=? WHERE id=1 AND lease=?')
        .run(now+300_000,message.slice(0,1000),lease);
      if(updated.changes&&failure?.fingerprint) {
        // A content/configuration fingerprint survives restarts and unrelated
        // writes. Deterministic failures require changed input or a manual retry.
        db.prepare('INSERT OR REPLACE INTO memory_summary_attempts VALUES(?,?,?,?)')
          .run(failure.fingerprint,failure.code,failure.retryable?now+300_000:null,now);
        if(failure.stage&&failure.settings){
          const remaining=stageFingerprint(failure.stage,failure.retryKey??'',this.stageRows(db,failure.settings,failure.stage,now));
          db.prepare('INSERT OR REPLACE INTO memory_summary_attempts VALUES(?,?,?,?)')
            .run(remaining,failure.code,failure.retryable?now+300_000:null,now);
        }
        db.exec('DELETE FROM memory_summary_attempts WHERE fingerprint NOT IN (SELECT fingerprint FROM memory_summary_attempts ORDER BY updated DESC LIMIT 256)');
      }
    });
  }
}
