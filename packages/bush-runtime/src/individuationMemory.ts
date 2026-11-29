import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { randomUUID } from 'node:crypto';
import { DEFAULT_MAX_CONTEXT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS } from '@cardbush/bush-protocol';
import { memorySummarySchema, normalizeIndividuation, type IndividuationSettings, type ModelRequest, type PersonalizationStatus } from '@cardbush/bush-protocol';
import { IndividuationStore, MemorySummaryValidationError, type MemorySnapshot, type MemorySummaryRejection } from './individuationStore.js';
import { memoryTokens, memoryHash } from './individuationText.js';
import { automaticHabitPairs, memoryBatches, memoryBatchMessages, bindMemoryBatchSummary, memoryTaskBudget, memoryConsolidationSnapshot } from './individuationBatch.js';
import { activeMemory } from './individuationJournal.js';
import { isContextLengthFailure } from './modelFailurePolicy.js';
import type { RuntimeInternalTaskRunner } from './runtimeInternalTask.js';
import type { RuntimeExecutionProgress } from './runtimeTurnExecution.js';

export type MemoryModel = Pick<ModelRequest,'model'|'providerBinding'|'metadata'|'reasoningEffort'|'maxOutputTokens'>;
type SummaryFailureCode = 'input_limit'|'output_limit'|'provider_failure'|'invalid_json'|'invalid_summary'|'snapshot_changed'|'cancelled'|'timeout';
class SummaryFailure extends Error {
  constructor(readonly code:SummaryFailureCode,readonly retryable=false,readonly detail?:string) { super(code); }
}
export const memoryReviewInstructions = renderPromptTemplate('memory-review');
export const memorySummaryInstructions = renderPromptTemplate('memory-consolidation');

/** Shared local maintenance and idle, bounded habit consolidation. */
export class IndividuationMemory {
  readonly store:IndividuationStore;
  private running?:Promise<PersonalizationStatus>;
  private controller?:AbortController;
  private progress?:PersonalizationStatus['summaryProgress'];
  private maintenance?:Promise<PersonalizationStatus>;
  private nextMaintenanceAt=0;
  private automaticPending?:{settings:IndividuationSettings;model:MemoryModel};
  private automaticTimer?:ReturnType<typeof setTimeout>;
  private automaticController?:AbortController;
  private closed=false;
  constructor(path:string,private readonly runTask:RuntimeInternalTaskRunner,private readonly idle?:()=>boolean) { this.store=new IndividuationStore(path); }

  async status(settings:IndividuationSettings,signal?:AbortSignal) {
    if(!settings.habits)this.cancelAutomatic();
    const status=await this.store.maintain(settings,signal);
    // Each stage releases its lease; the job stays running between stages.
    return {...status,running:Boolean(this.running)||status.running,summaryProgress:this.progress};
  }

  schedule(settings:IndividuationSettings,model?:MemoryModel) {
    if(!this.closed&&this.idle&&model) {
      if(settings.habits) {
        this.automaticPending={settings,model};
        this.deferAutomatic();
      } else this.cancelAutomatic();
    }
    if(this.closed || this.running || !settings.habits&&!settings.predictions) return;
    if(this.maintenance)return this.maintenance;
    if(Date.now()<this.nextMaintenanceAt)return;
    // Tool and conversation hooks only schedule work and never await a model.
    const operation=this.store.maintain(settings).then(status=>{
      this.nextMaintenanceAt=Date.now()+60_000;return status;
    }).finally(()=>{if(this.maintenance===operation)this.maintenance=undefined;});
    this.maintenance=operation;
    void operation.catch(()=>undefined);
    return operation;
  }
  private cancelAutomatic() {
    clearTimeout(this.automaticTimer);
    this.automaticTimer=undefined;
    this.automaticPending=undefined;
    this.automaticController?.abort();
  }
  private deferAutomatic() {
    if(this.closed||this.automaticTimer||!this.automaticPending)return;
    this.automaticTimer=setTimeout(()=>{
      this.automaticTimer=undefined;
      const pending=this.automaticPending;
      if(this.closed||!pending)return;
      if(this.running||!this.idle?.()){this.deferAutomatic();return;}
      this.automaticPending=undefined;
      const controller=this.automaticController=new AbortController();
      const operation=this.runAutomatic(pending.settings,pending.model,controller.signal).finally(()=>{
        this.running=undefined;this.automaticController=undefined;this.progress=undefined;this.deferAutomatic();
      });
      this.running=operation;
      void operation.catch(()=>undefined);
    },1000);
    this.automaticTimer.unref();
  }
  private async runAutomatic(settings:IndividuationSettings,model:MemoryModel,signal:AbortSignal) {
    const status=await this.store.maintain(settings,signal);
    if(status.habitTokens<settings.habitTokenThreshold)return status;
    if(!this.idle?.()){this.automaticPending??={settings,model};return status;}
    const context=Number(model.metadata.contextWindowTokens)||DEFAULT_MAX_CONTEXT_TOKENS;
    const budget=memoryTaskBudget(context,Math.min(model.maxOutputTokens??DEFAULT_MAX_OUTPUT_TOKENS,4000));
    const instructions=renderPromptTemplate('memory-automatic-habits');
    const inputBudget=Math.floor((budget.inputTokens-64)/1.5)-memoryTokens(JSON.stringify(instructions))-128;
    if(inputBudget<=0)return status;
    const snapshot=await this.store.beginAutomaticHabits(settings,rows=>automaticHabitPairs(rows,inputBudget),signal);
    if(!snapshot)return this.store.status(settings,signal);
    try {
      // Preparing the SQLite snapshot yields to foreground work. Recheck before
      // dispatch and release an unused reservation if a new Turn arrived.
      if(!this.idle?.()){
        await this.store.releaseAutomaticHabits(snapshot);
        if(!signal.aborted)this.automaticPending??={settings,model};
        return status;
      }
      const messages=memoryBatchMessages(snapshot,instructions),id=randomUUID();
      if(Math.ceil(memoryTokens(JSON.stringify(messages))*1.5)+64>budget.inputTokens)
        throw new SummaryFailure('input_limit');
      let rejected=0;
      await this.store.withSnapshot(snapshot,signal,async taskSignal=>{
        const {terminal}=await this.runTask({
          protocol:'bush.model_request.v1',requestId:`habit-maintenance-${id}`,sessionId:`internal-habit-${id}`,turnId:`habit-maintenance-${id}`,
          model:model.model,providerBinding:model.providerBinding,reasoningEffort:model.reasoningEffort,tools:[],permissionMode:'ask_for_approval',
          requestCapabilities:{vision:false,interactiveRequests:false},maxOutputTokens:budget.outputTokens,messages,
          metadata:{runtimeMaintenance:'automatic_habit_merge',contextWindowTokens:context},
        },{
          maxProviderAttempts:1,localInputTokenEstimate:true,signal:taskSignal,timeouts:{firstResponseMs:300_000,idleMs:120_000,totalMs:600_000},
          onProgress:value=>{this.progress={...value,stage:'habits',batch:1,batches:1,rejected};},
          acceptResult:async(text,acceptSignal)=>{
            let value:unknown;
            try {value=JSON.parse(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/,'$1'));}
            catch {throw new SummaryFailure('invalid_json');}
            const parsed=memorySummarySchema.safeParse(value);
            if(!parsed.success||parsed.data.predictions.length||parsed.data.reviews.length||
              memoryTokens(JSON.stringify(parsed.data))>budget.outputTokens)throw new SummaryFailure('invalid_summary');
            const result=await this.store.apply(snapshot,bindMemoryBatchSummary(parsed.data,snapshot),settings,acceptSignal,{partial:true,keepLease:true});
            rejected=result.rejected.length;
          },
        });
        if(terminal.payload.status!=='completed')throw new SummaryFailure(terminal.payload.status==='stopped'?'cancelled':'provider_failure');
      });
      return await this.store.finish(snapshot,settings,rejected,signal);
    } catch(error) {
      const code=signal.aborted?'cancelled':error instanceof SummaryFailure?error.code:
        error instanceof MemorySummaryValidationError?'invalid_summary':
        error instanceof Error&&'code' in error&&error.code==='memory_snapshot_changed'?'snapshot_changed':'provider_failure';
      const detail=error instanceof MemorySummaryValidationError?` reason=${error.reason}.`:'';
      await this.store.fail(snapshot.lease,`memory_summary_${code}: stage=habits.${detail}`);
      return this.store.status(settings);
    }
  }
  compact(settings:IndividuationSettings,model:MemoryModel,manual=true,signal?:AbortSignal):Promise<PersonalizationStatus> {
    if(this.closed) return Promise.reject(new Error('Memory service is closed.'));
    if(this.running) return this.running;
    const controller=new AbortController();this.controller=controller;
    const abort=()=>controller.abort(signal?.reason); signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted) abort();
    const operation=this.run(settings,model,manual,controller.signal).finally(()=>{
      signal?.removeEventListener('abort',abort);if(this.running===operation) {this.running=undefined;this.controller=undefined;this.progress=undefined;}
    });this.running=operation;return operation;
  }
  private async run(settings:IndividuationSettings,model:MemoryModel,manual:boolean,signal:AbortSignal) {
    settings=normalizeIndividuation(settings);
    const configured=Number(model.metadata?.contextWindowTokens);
    const context=Number.isFinite(configured)&&configured>0?Math.floor(configured):DEFAULT_MAX_CONTEXT_TOKENS;
    const budget=memoryTaskBudget(context,model.maxOutputTokens??DEFAULT_MAX_OUTPUT_TOKENS);
    const reasoningEffort=model.reasoningEffort;
    const retryKey=JSON.stringify(['summary-batches-v6',model.model,model.providerBinding,reasoningEffort,context,budget,settings]);
    const initial=await this.store.status(settings,signal);
    for(const stage of ['events','habits'] as const) {
      signal.throwIfAborted();
      // An explicit request processes events first; an under-threshold habit stage
      // does not immediately re-summarize its output. Habit-only maintenance remains available.
      const force=manual&&(stage==='events'||initial.eventTokens+(initial.evidenceTokens??0)===0||initial.habitTokens>=settings.habitTokenThreshold||initial.lastError?.includes('stage=habits')===true);
      const snapshot=await this.store.begin(settings,stage,force,signal,retryKey);
      if(!snapshot)continue;
      const instructions=memorySummaryInstructions+`\nStage: ${stage}. Habits enabled: ${settings.habits}. Predictions enabled: ${settings.predictions}. Disabled arrays must be empty.`+
        (stage==='habits'?' Only merge the supplied habits. Return empty predictions and reviews.':' Existing habits are managed separately.');
      let progress:RuntimeExecutionProgress|undefined,batchIndex=0,batchCount=0,rejected=0,reductionCredit=0;
      const records=new Map(snapshot.records.map(row=>[row.id,row]));
      const reviewed=new Set(snapshot.reviewedPairs??[]);
      // Concurrent review calls share one short, ordered commit queue, never a long SQL transaction.
      let commits=Promise.resolve();
      try {
        await this.store.withSnapshot(snapshot,signal,async batchSignal=>{
          const processBatches=async(batches:MemorySnapshot[],instructions:string,reviewOnly=false)=>{
          if(reviewOnly)batches=[...batches].sort((a,b)=>(b.reviewPairs?.length??0)-(a.reviewPairs?.length??0));
          const offset=batchCount;batchCount+=batches.length;
          let next=0,completed=0,failure:{error:unknown;progress:RuntimeExecutionProgress|undefined;index:number}|undefined;
          const execute=async(planned:MemorySnapshot,index:number)=>{
            let localProgress:RuntimeExecutionProgress|undefined;
            try{
            batchSignal.throwIfAborted();
            let current:MemorySnapshot={...planned,records:planned.records.map(row=>records.get(row.id)!).filter(row=>activeMemory(row,Date.now())),
              reviewedPairs:[...reviewed]};
            current.reviewPairs=current.reviewPairs?.filter(([prediction,evidence])=>!reviewed.has(memoryHash(`${prediction}:${evidence}`))&&current.records.some(row=>row.id===prediction)&&current.records.some(row=>row.id===evidence));
            if(!current.records.length)return;
            let corrections:MemorySummaryRejection[]=[];
            // One local correction at most. Successful entries are never requested again.
            for(let attempt=0;attempt<2;attempt++){
              let result:Awaited<ReturnType<IndividuationStore['apply']>>|undefined;
              const id=randomUUID(),messages=memoryBatchMessages(current,instructions,reviewOnly);
              if(attempt)messages.splice(1,0,{role:'developer',content:'Correct only the remaining rejected items. Already accepted results are saved. Keep any unsupported candidate out. Reasons: '+JSON.stringify(corrections.map(item=>item.reason))});
              const {terminal}=await this.runTask({
                protocol:'bush.model_request.v1',requestId:`memory-${id}`,sessionId:`internal-memory-${id}`,turnId:`memory-${id}`,
                model:model.model,providerBinding:model.providerBinding,tools:[],permissionMode:'ask_for_approval',reasoningEffort,
                requestCapabilities:{vision:false,interactiveRequests:false},maxOutputTokens:budget.outputTokens,messages,
                metadata:{runtimeMaintenance:'personalization_summary',memoryStage:stage,memoryPhase:reviewOnly?'review':'consolidate',contextWindowTokens:context},
              },{
                signal:batchSignal,timeouts:{firstResponseMs:300_000,idleMs:120_000,totalMs:900_000},
                onProgress:value=>{localProgress=value;progress=value;batchIndex=offset+completed+1;this.progress={stage,...value,batch:batchIndex,batches:batchCount,rejected};},
                acceptResult:async(text,taskSignal)=>{
                  let value:unknown;
                  try{value=JSON.parse(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/,'$1'));}
                  catch{throw new SummaryFailure('invalid_json');}
                  const parsed=memorySummarySchema.safeParse(value);
                  if(!parsed.success)throw new SummaryFailure('invalid_summary',false,'schema');
                  if(memoryTokens(JSON.stringify(parsed.data))>budget.outputTokens)throw new SummaryFailure('invalid_summary',false,'oversized');
                  // A review cannot rewrite memory. Consolidation cannot recount evidence.
                  const scoped=reviewOnly?{habits:[],predictions:[],reviews:parsed.data.reviews}:{...parsed.data,reviews:[]};
                  const commit=commits.then(async()=>{
                    // Rebase only revisions committed by this job. External edits are still
                    // detected by the store's frozen-source revision checks.
                    const latest={...current,records:current.records.map(row=>records.get(row.id)!)};
                    result=await this.store.apply(latest,bindMemoryBatchSummary(scoped,current),settings,taskSignal,{partial:true,keepLease:true,reductionCredit});
                    reductionCredit=Math.max(0,reductionCredit+result.reducedTokens);
                    for(const row of result.changedRecords)records.set(row.id,row);
                    for(const id of result.reviewedPairs)reviewed.add(id);
                  });
                  commits=commit.then(()=>undefined,()=>undefined);
                  await commit;
                },
              });
              const {status,reason,details}=terminal.payload;
              if(status!=='completed'){
                if(reason==='model_request_timeout')throw new SummaryFailure('timeout',true,String(details.timeoutReason));
                if(status==='stopped')throw new SummaryFailure('cancelled',true);
                if(reason==='current_turn_context_limit_exceeded'||isContextLengthFailure({code:reason,status:typeof details.status==='number'?details.status:undefined}))throw new SummaryFailure('input_limit');
                if(reason==='model_output_limit_exceeded')throw new SummaryFailure('output_limit');
                if(reason==='tools_disabled')throw new SummaryFailure('invalid_summary',false,'tools_disabled');
                throw new SummaryFailure('provider_failure',details.retryable===true);
              }
              if(!result)throw new SummaryFailure('invalid_summary');
              corrections=result.rejected.filter(item=>!item.reason.endsWith('/pending_evidence'));
              if(!corrections.length)break;
              const repairable=corrections.filter(item=>!['unsupported_promotion','insufficient_reduction','retired_source'].includes(item.reason));
              const repairIds=new Set(repairable.flatMap(item=>item.sources));
              const remaining=current.records.map(row=>records.get(row.id)!).filter(row=>repairIds.has(row.id)&&activeMemory(row,Date.now()));
              if(attempt||!remaining.length){rejected+=corrections.length;break;}
              rejected+=corrections.length-repairable.length;
              current={...current,records:remaining,reviewPairs:current.reviewPairs?.filter(([prediction,evidence])=>!reviewed.has(memoryHash(`${prediction}:${evidence}`))&&repairIds.has(prediction)&&repairIds.has(evidence)),reviewedPairs:[...reviewed]};
            }
            completed++;
            }catch(error){failure??={error,progress:localProgress,index};}
          };
          const worker=async()=>{while(next<batches.length&&!failure){const index=next++;await execute(batches[index]!,offset+index+1);}};
          // Review only reads immutable text and produces disjoint pair outcomes. At most
          // two Runtime calls overlap; rewriting candidates always remains sequential.
          await Promise.all(Array.from({length:Math.min(reviewOnly?2:1,batches.length)},worker));
          if(failure){progress=failure.progress;batchIndex=failure.index;throw failure.error;}
          };
          if(stage==='events'){
            await processBatches(memoryBatches(snapshot,memoryReviewInstructions,budget.inputTokens,true),memoryReviewInstructions,true);
            if(!rejected){
              const candidates=memoryConsolidationSnapshot({...snapshot,records:[...records.values()],reviewedPairs:[...reviewed]},settings);
              await processBatches(memoryBatches(candidates,instructions,budget.inputTokens),instructions);
            }
          }else await processBatches(memoryBatches(snapshot,instructions,budget.inputTokens),instructions);
        });
        const status=await this.store.finish({...snapshot,records:[...records.values()]},settings,rejected,signal);
        if(rejected)return status;
      }catch(error){
        const failure=signal.aborted?new SummaryFailure('cancelled',true):error instanceof SummaryFailure?error
          :error instanceof Error&&'code' in error&&(error.code==='model_context_limits_invalid'||error.code==='memory_batch_input_limit')?new SummaryFailure('input_limit')
          :error instanceof Error&&'code' in error&&error.code==='memory_snapshot_changed'?new SummaryFailure('snapshot_changed',true,'reason' in error&&typeof error.reason==='string'?error.reason:undefined)
          :error instanceof MemorySummaryValidationError?new SummaryFailure('invalid_summary',false,error.reason+(error.detail?`/${error.detail}`:''))
          :new SummaryFailure('provider_failure',true);
        const retry=failure.retryable?'Temporary failure; retry manually later.':'Review the records/configuration before retrying manually.';
        const finish=['stop','length','max_tokens','tool_calls','end_turn'].includes(progress?.finishReason??'')?progress!.finishReason:'other';
        const message=`memory_summary_${failure.code}: stage=${stage}, ${failure.detail?`reason=${failure.detail}, `:''}finish=${finish}, input=${progress?.inputTokens??'unknown'}, output=${progress?.outputTokens??'unknown'}/${budget.outputTokens}, records=${snapshot.records.length}, batch=${batchIndex}/${batchCount}, elapsedMs=${progress?Math.max(0,Date.now()-progress.startedAt):0}, textChars=${progress?.textChars??0}, reasoningChars=${progress?.reasoningChars??0}. Valid completed batches were saved; remaining originals retained. ${retry}`;
        await this.store.fail(snapshot.lease,message,{fingerprint:snapshot.fingerprint,code:failure.code,retryable:failure.retryable,stage,settings,retryKey});
        throw new Error(message,{cause:error});
      }finally{this.progress=undefined;}
    }
    return this.store.status(settings,signal);
  }
  async close() { this.closed=true;this.cancelAutomatic();this.controller?.abort();await this.running?.catch(()=>undefined);await this.maintenance?.catch(()=>undefined); }
}
