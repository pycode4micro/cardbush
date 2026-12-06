import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { assetQuerySchema, assetRefSchema, assetSubmissionSchema } from '@cardbush/bush-protocol';
import { AssetLibrary, assetFailure, assetProjectScope, type AssetActor } from './assetLibrary.js';
import type { ToolAdmissionContext, ToolRegistry } from './toolRegistry.js';
import { isWithin } from './workspaceAccessPolicy.js';
import { executionWorkspace } from './workspaceExecutionMode.js';

const query = z.union([assetQuerySchema, assetRefSchema.partial({ version: true })]);
const libraries = new WeakMap<ToolRegistry,AssetLibrary>();
type AssetContext = Pick<ToolAdmissionContext, 'turn'|'sessionId'>;
function source(context: AssetContext) {
  const meta = context.turn?.request.metadata ?? {};
  if (meta.toolExecutionPolicy === 'web_restricted' || meta.remoteDelegation && !meta.workspaceDir) throw assetFailure('asset_workspace_required');
  const project = typeof meta.projectDir === 'string' ? meta.projectDir : '';
  const directory = executionWorkspace(meta);
  if (typeof directory !== 'string' || !isAbsolute(directory) || project && !isAbsolute(project)) throw assetFailure('asset_workspace_required');
  const actor: AssetActor = { project, scope: project ? assetProjectScope(project) : 'session:'+String(meta.parentSessionId || context.sessionId),
    creator: String(meta.registeredAgentId || meta.pluginAgentId || meta.agentId || context.sessionId), session: context.sessionId };
  return { actor,directory };
}

export function registerAssetTools(registry: ToolRegistry, library: AssetLibrary) {
  libraries.set(registry,library);
  registry.register({
    definition: { name:'asset_search', description:'Find reusable files and engine projects in the current project and shared asset library by purpose, name, creator, project or tags. Use asset_id and optional version for a manifest. Use concise search terms.',
      inputSchema: { type:'object', properties: { ...z.toJSONSchema(assetQuerySchema,{io:'input'}).properties,
        ...z.toJSONSchema(assetRefSchema.partial({ version:true }),{io:'input'}).properties },additionalProperties:false } },
    manifest:{ effect_kind:'observation',operation:'asset.search',owner:'runtime',risk:'low',dispatch_scope:'session',mutating:false },
    visibleToChild:true, deferredSchema:true, parallelSafe:true, decodeInput:value => query.parse(value),
    execute:ctx => { const { actor } = source(ctx); return 'asset_id' in ctx.input ? library.get(ctx.input.asset_id,ctx.input.version,actor) : library.search(ctx.input,actor); },
  });
  registry.register({
    definition:{ name:'asset_submit',description:'Publish an immutable asset version from exact workspace-relative files, preserving their relative paths. Include a short purpose and search tags. For an update supply base with the version you edited; for a derivative supply derived_from. Set shared only to publish to other projects on this host. Reuse submission_key when retrying the same submission.',
      inputSchema:z.toJSONSchema(assetSubmissionSchema,{io:'input'}) },
    manifest:{ effect_kind:'mutation',operation:'asset.submit',owner:'runtime',risk:'medium',dispatch_scope:'session',mutating:true },
    visibleToChild:true, deferredSchema:true, decodeInput:value => assetSubmissionSchema.parse(value),
    authorize:ctx => {
      const { actor, directory } = source(ctx);
      const shared = ctx.input.shared ?? (ctx.input.base && library.get(ctx.input.base.asset_id,ctx.input.base.version,actor).shared);
      if (shared) return {kind:'ask',request:{reason:'Share these files with other projects in the local asset library.',actions:['asset.share'],
        targets:ctx.input.files.map(path => ({kind:'filesystem_path',value:resolve(directory,path)})),capabilityIds:['asset.share:'+actor.scope]}};
      return {kind:'allow'};
    },
    execute:ctx => { const {actor,directory} = source(ctx); return library.submit(ctx.input,actor,directory,ctx.turnId+':'+ctx.toolCall.id,ctx.signal); },
  });
  registry.register({
    definition:{ name:'asset_checkout',description:'Copy a specific accessible asset version and all declared dependencies into your current workspace. Returns the local entry path and records this project reference. Repeated checkouts preserve existing edits.',
      inputSchema:z.toJSONSchema(assetRefSchema) },
    manifest:{ effect_kind:'mutation',operation:'asset.checkout',owner:'runtime',risk:'low',dispatch_scope:'session',mutating:true },
    visibleToChild:true, deferredSchema:true, decodeInput:value => assetRefSchema.parse(value),
    execute:ctx => { const {actor,directory} = source(ctx); return library.checkout(ctx.input,actor,directory,ctx.signal); },
  });
}

const outputs = z.array(z.object({ path:z.string(), sha256:z.string().regex(/^[a-f0-9]{64}$/) })).min(1).max(128);
/** Opt-in producer contract. Only admitted output arguments inside the execution workspace can become assets. */
export async function collectAssetOutputs(registry: ToolRegistry, ctx: AssetContext, result: unknown, input: unknown, receiptId: string, signal?: AbortSignal) {
  const library = libraries.get(registry);
  if (!library || !result || typeof result !== 'object' || !('_meta' in result)) return;
  const meta = result._meta as Record<string,unknown> | undefined;
  if (!meta || !Object.hasOwn(meta,'cardbush/asset_outputs')) return;
  const saved = [];
  try {
    const files = outputs.parse(meta['cardbush/asset_outputs']);
    const args = input as { output?:string; outputs?:string[] };
    const declared = new Set(Array.isArray(args.outputs) ? args.outputs : [args.output]);
    const { actor,directory } = source(ctx);
    for (const [i,file] of files.entries()) {
      if (!declared.has(file.path) || !isAbsolute(file.path) || !isWithin(directory,file.path)) throw assetFailure('asset_output_outside_workspace');
      const entry = basename(file.path);
      saved.push(await library.submit({name:entry,entry,files:[entry]},actor,dirname(file.path),receiptId+':'+i,signal,new Map([[entry,file.sha256]])));
    }
    return { assets:saved };
  } catch (error) {
    return { assets:saved, error: error instanceof Error ? error.message : 'asset_capture_failed' };
  }
}
