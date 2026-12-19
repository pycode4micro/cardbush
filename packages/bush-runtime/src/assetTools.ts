import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { realpath, stat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  ASSET_PREVIEW_PREFIX, PERSONAL_ASSISTANT_SESSION, assetCategoryBrowseSchema, assetOutputIntentSchema, assetOutputIntentsSchema,
  assetQuerySchema, assetRefSchema, assetSubmissionSchema, type AssetOutputIntent, type ModelRequest,
} from '@cardbush/bush-protocol';
import { AssetLibrary, assetFailure, assetProjectScope, type AssetActor } from './assetLibrary.js';
import { childAgentToolDenial } from './childAgentPolicy.js';
import { pluginCommandDeniesTool } from './pluginCommandTools.js';
import type { ToolAdmissionContext, ToolRegistry } from './toolRegistry.js';
import type { ToolExecutionStore } from './toolExecutionStore.js';
import { isWithin, normalizeIdentity } from './workspaceAccessPolicy.js';
import { executionWorkspace } from './workspaceExecutionMode.js';
import { isAssistantAssignmentScope } from './assistantDelegationOrigins.js';
import { isLocalDesktopConversation } from './hostAgentContext.js';
import { boundPreset } from './registeredAgentPresets.js';

const query = z.union([assetQuerySchema, assetRefSchema.partial({ version: true }), assetCategoryBrowseSchema]);
const assignProject = z.object({
  directory: z.string().trim().min(1).max(4096),
  assets: z.array(assetRefSchema).max(256),
}).strict().refine(input => new Set(input.assets.map(ref => ref.asset_id)).size === input.assets.length);
const libraries = new WeakMap<ToolRegistry,AssetLibrary>();
type AssetContext = Pick<ToolAdmissionContext, 'turn'|'sessionId'>;
function canAssignAssetProject(request?: ModelRequest) {
  return boundPreset(request)?.registration.allowed_tools?.includes('asset_assign_project') === true;
}
function isLocalOwner(request?: ModelRequest) {
  if (canAssignAssetProject(request)) return true;
  const meta = request?.metadata;
  return request?.sessionId === PERSONAL_ASSISTANT_SESSION && meta?.agentRole !== 'child' &&
    !meta?.remoteDelegation && !meta?.botSourceRef && !(Array.isArray(meta?.botSourceRefs) && meta.botSourceRefs.length) &&
    !['web_restricted', 'none'].includes(String(meta?.toolExecutionPolicy));
}
function sessionScope(context: AssetContext) {
  const meta = context.turn?.request.metadata;
  return 'session:' + (meta?.agentRole === 'child' && typeof meta.parentSessionId === 'string' ? meta.parentSessionId : context.sessionId);
}
function assetBindingScope(context: AssetContext) {
  const request = context.turn?.request;
  if (!request) return;
  const scope = sessionScope(context);
  if (scope === `session:${PERSONAL_ASSISTANT_SESSION}`) {
    const assignment = request.metadata.assistantAssignmentScope;
    return isLocalOwner(request) && isAssistantAssignmentScope(assignment) ? assignment : undefined;
  }
  if (canAssignAssetProject(request) || isLocalDesktopConversation(request)) return scope;
}
function source(context: AssetContext, library: AssetLibrary) {
  const meta = context.turn?.request.metadata ?? {};
  if (meta.toolExecutionPolicy === 'web_restricted' || meta.remoteDelegation && !meta.workspaceDir) throw assetFailure('asset_workspace_required');
  const scope = sessionScope(context);
  const binding = assetBindingScope(context);
  const project = (typeof meta.projectDir === 'string' ? meta.projectDir : '') ||
    (binding ? library.boundProject(binding) ?? '' : '');
  const directory = executionWorkspace(meta);
  if (directory && !isAbsolute(directory) || project && !isAbsolute(project)) throw assetFailure('asset_workspace_required');
  const actor: AssetActor = { project, scope: project ? assetProjectScope(project) : scope,
    ...(project && (binding || isLocalOwner(context.turn?.request)) ? { unassignedScope: scope } : {}),
    creator: String(meta.registeredAgentId || meta.pluginAgentId || meta.agentId || context.sessionId), session: context.sessionId };
  return { actor,directory };
}
function fileSource(context: AssetContext, library: AssetLibrary) {
  const { actor, directory } = source(context, library);
  if (!directory) throw assetFailure('asset_workspace_required');
  if (isWithin(library.root,directory)) throw assetFailure('asset_unavailable');
  return { actor, directory };
}

async function projectDirectory(context: AssetContext, requested: string) {
  if (!context.turn || !canAssignAssetProject(context.turn.request) || context.turn.request.metadata.assistantReportId) throw assetFailure('asset_project_unavailable');
  const root = executionWorkspace(context.turn.request.metadata);
  if (!isAbsolute(requested) && (!root || !isAbsolute(root))) throw assetFailure('asset_workspace_required');
  const directory = isAbsolute(requested) ? resolve(requested) : resolve(root!, requested);
  const canonical = await realpath(directory).catch(() => undefined);
  if (!canonical || normalizeIdentity(canonical) !== normalizeIdentity(directory) || !(await stat(canonical)).isDirectory()) {
    throw assetFailure('asset_project_unavailable');
  }
  return { directory: canonical, withinWorkspace: Boolean(root && isWithin(root, canonical)) };
}

function workspaceUsage(when: string) {
  return {
    when,
    applicable({ metadata }: ModelRequest) {
      const directory = executionWorkspace(metadata);
      return !!directory && isAbsolute(directory) && (!metadata.remoteDelegation || !!metadata.workspaceDir) &&
        (!metadata.projectDir || typeof metadata.projectDir === 'string' && isAbsolute(metadata.projectDir));
    },
  };
}

/** Only consider this attempt's recorded file changes. Revisions after a save
 * reopen the decision. File type and suitability are the author's judgment. */
function needsAssetDecision(request: ModelRequest, executions: ToolExecutionStore) {
  const root = executionWorkspace(request.metadata);
  if (!root) return false;
  const { sessionId, turnId } = request;
  const changed = new Set<string>();
  const saved = new Set<string>();
  const key = (path: string) => normalizeIdentity(resolve(root, path));
  for (const record of executions.listTurnSummaries(sessionId, turnId)) {
    for (const change of record.workspaceChanges) {
      if (change.previous_path) changed.delete(key(change.previous_path));
      const file = key(change.path);
      if (change.status === 'deleted') changed.delete(file);
      else if (isWithin(root, file)) changed.add(file);
    }
    if (record.actionManifest?.owner !== 'runtime' || record.actionManifest.operation !== 'asset.submit' ||
        record.toolCall.name !== 'asset_submit' || record.outcome !== 'returned' || record.resultError) continue;
    const receipt = executions.get(sessionId, turnId, record.toolCall.id);
    if (!receipt) continue;
    const ref = assetRefSchema.safeParse(receipt.result);
    if (!ref.success) continue;
    // Retrying an idempotent submission can return an earlier immutable version.
    const version = ref.data.asset_id + '@' + ref.data.version;
    if (saved.has(version)) continue;
    try {
      const { files } = assetSubmissionSchema.parse(JSON.parse(receipt.toolCall.argumentsText));
      saved.add(version);
      for (const file of files) changed.delete(key(file));
    } catch { /* An incomplete receipt cannot establish coverage. */ }
  }
  return changed.size > 0;
}

function storageRoots(path: string): string[] {
  const lexical = resolve(path);
  try { return [...new Set([lexical,realpathSync.native(lexical)])]; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(lexical) === lexical) throw error;
    return storageRoots(dirname(lexical)).map(root => join(root,basename(lexical)));
  }
}

export function registerAssetTools(registry: ToolRegistry, library: AssetLibrary, executions?: ToolExecutionStore) {
  libraries.set(registry,library);
  let roots: string[] | undefined, temps: string[] | undefined;
  registry.protectStorage((path,recursive) => {
    roots ??= storageRoots(library.root);
    temps ??= storageRoots(tmpdir());
    const key = normalizeIdentity(path);
    if (roots.some(root => isWithin(root,path) || recursive && isWithin(path,root)) ||
        temps.some(temp => key.startsWith(normalizeIdentity(join(temp,ASSET_PREVIEW_PREFIX))) || recursive && isWithin(path,temp))) {
      throw assetFailure('asset_storage_private');
    }
  });
  const search = workspaceUsage('When existing work could fit the task, search the local library before creating a replacement.');
  const submit = workspaceUsage('Handoff step for verified reusable files you create or revise (icons, illustrations, templates, models). Save one local version before team_submit or final delivery and pass on asset_id and version. Use shared=false for Team handoff. Skip drafts, sensitive or prohibited files and outputs already captured in asset_library.assets.');
  const checkout = workspaceUsage('To use an existing asset or a version passed by another agent, check out that version into the workspace.');
  registry.register({
    deferredUsage: search,
    definition: { name:'asset_search', description: search.when + ' Find reusable assets by metadata or a bundled filename or relative path. Hits include the owning asset, version and matched_paths. Filter by media_type of the entry or by custom kind. Browse categories with action="categories", optional parent_id and exact project path (defaults to your project). Use category_id for a subtree, null for unclassified, or asset_id and optional version for the full manifest.',
      inputSchema: { type:'object', properties: { ...z.toJSONSchema(assetQuerySchema,{io:'input'}).properties,
        ...z.toJSONSchema(assetRefSchema.partial({ version:true }),{io:'input'}).properties,
        ...z.toJSONSchema(assetCategoryBrowseSchema.pick({action:true,parent_id:true}),{io:'input'}).properties },additionalProperties:false } },
    manifest:{ effect_kind:'observation',operation:'asset.search',owner:'runtime',risk:'low',dispatch_scope:'session',mutating:false },
    visibleToChild:true, deferredSchema:true, parallelSafe:true, decodeInput:value => query.parse(value),
    execute:ctx => {
      const { actor } = source(ctx, library);
      if ('action' in ctx.input) return library.browseCategories(ctx.input,actor);
      if ('asset_id' in ctx.input) return library.get(ctx.input.asset_id,ctx.input.version,actor);
      return library.search(ctx.input,actor);
    },
  });
  registry.register({
    deferredUsage: { ...submit, needsDeliveryCheck: executions && (request => needsAssetDecision(request, executions)) },
    definition:{ name:'asset_submit',description: submit.when + ' Publish an immutable asset version from exact workspace-relative files, preserving their relative paths. Include a short purpose and search tags. Use category_id from your project to file the asset. For an update supply base with the version you edited; omitting category_id preserves its placement. For a derivative supply derived_from. Only share across projects on explicit request. Updates inherit shared unless overridden. Reuse submission_key when retrying the same submission.',
      inputSchema:z.toJSONSchema(assetSubmissionSchema,{io:'input'}) },
    manifest:{ effect_kind:'mutation',operation:'asset.submit',owner:'runtime',risk:'medium',dispatch_scope:'session',mutating:true },
    visibleToChild:true, deferredSchema:true, decodeInput:value => assetSubmissionSchema.parse(value),
    authorize:ctx => {
      const { actor, directory } = fileSource(ctx, library);
      const shared = ctx.input.shared ?? (ctx.input.base && library.get(ctx.input.base.asset_id,ctx.input.base.version,actor).shared);
      if (shared) return {kind:'ask',request:{reason:'Share these files with other projects in the local asset library.',actions:['asset.share'],
        targets:ctx.input.files.map(path => ({kind:'filesystem_path',value:resolve(directory,path)})),capabilityIds:['asset.share:'+actor.scope],
        ...(ctx.turn?.request.metadata.teamRunId ? { requiresHuman: true } : {})}};
      return {kind:'allow'};
    },
    execute:ctx => { const {actor,directory} = fileSource(ctx, library); return library.submit(ctx.input,actor,directory,ctx.turnId+':'+ctx.toolCall.id,ctx.signal); },
  });
  registry.register({
    deferredUsage: checkout,
    definition:{ name:'asset_checkout',description: checkout.when + ' Includes all declared dependencies. Returns the local entry path and records this project reference. Repeated checkouts preserve existing edits.',
      inputSchema:z.toJSONSchema(assetRefSchema) },
    manifest:{ effect_kind:'mutation',operation:'asset.checkout',owner:'runtime',risk:'low',dispatch_scope:'session',mutating:true },
    visibleToChild:true, deferredSchema:true, decodeInput:value => assetRefSchema.parse(value),
    execute:ctx => { const {actor,directory} = fileSource(ctx, library); return library.checkout(ctx.input,actor,directory,ctx.signal); },
  });
  registry.register<z.infer<typeof assignProject>>({
    definition: { name: 'asset_assign_project',
      description: 'Only when requested, associate an existing local project with the owning conversation or Assistant assignment and move selected unassigned session assets into its catalog. Supply exact asset IDs and versions; use an empty list to associate the project without moving assets. This does not switch the filesystem workspace, move source files, or publish assets to other projects.',
      inputSchema: z.toJSONSchema(assignProject, { io: 'input' }) },
    manifest: { effect_kind: 'mutation', operation: 'asset.assign_project', owner: 'runtime', risk: 'medium', dispatch_scope: 'session', mutating: true },
    modelAvailable: request => canAssignAssetProject(request) && !request.metadata.assistantReportId,
    deferredSchema: true, decodeInput: value => assignProject.parse(value),
    authorize: async ctx => {
      const { directory, withinWorkspace } = await projectDirectory(ctx, ctx.input.directory);
      if (withinWorkspace) return { kind: 'allow' };
      return { kind: 'ask', request: { reason: 'Associate the Assistant asset library with this project outside the current workspace.',
        actions: ['asset.assign_project'], targets: [{ kind: 'filesystem_path', value: directory }],
        capabilityIds: ['asset.assign_project:' + normalizeIdentity(directory)], requiresHuman: true } };
    },
    execute: async ctx => {
      const assignment = assetBindingScope(ctx);
      if (!assignment) throw assetFailure('asset_project_unavailable');
      const { directory } = await projectDirectory(ctx, ctx.input.directory);
      ctx.signal?.throwIfAborted();
      return library.assignProject(sessionScope(ctx), assignment, directory, ctx.input.assets);
    },
  });
}

const outputs = z.array(z.object({
  path:z.string().min(1), sha256:z.string().regex(/^[a-f0-9]{64}$/),
  purpose:z.string().optional(), base:assetRefSchema.optional(),
}).strict()).min(1).max(128);

function admittedOutputs(receipt: unknown, input: unknown, directory: string) {
  const files = outputs.parse(receipt);
  const args = input as { output?:string; outputs?:string[]; asset_outputs?:unknown };
  const paths = Array.isArray(args.outputs) ? args.outputs : [args.output];
  const decisions = assetOutputIntentsSchema.optional().parse(args.asset_outputs);
  if (decisions && (decisions.length !== paths.length || files.length !== paths.length))
    throw assetFailure('asset_output_mismatch');
  const seen = new Set<string>(), revisions = new Set<string>();
  return files.map(({path,sha256,...fields},index) => {
    if (!paths.includes(path) || !isAbsolute(path) || !isWithin(directory,path))
      throw assetFailure('asset_output_outside_workspace');
    const key = normalizeIdentity(path);
    if (seen.has(key)) throw assetFailure('asset_output_mismatch');
    seen.add(key);
    // Old producers declared new deliveries with just path and digest. Only the
    // admitted call can grant a producer a particular version to update.
    const intent: AssetOutputIntent = Object.keys(fields).length ? assetOutputIntentSchema.parse(fields) : {purpose:'delivery'};
    if (decisions && (path !== paths[index] || !isDeepStrictEqual(intent,decisions[index])))
      throw assetFailure('asset_output_mismatch');
    if (intent.purpose === 'revision') {
      if (!decisions || revisions.has(intent.base.asset_id)) throw assetFailure('asset_output_mismatch');
      revisions.add(intent.base.asset_id);
    }
    return {path,sha256,...intent};
  });
}

// Discovery may route manual submission through a different agent. Enforce
// explicit write restrictions independently of the visible model catalog.
function requireCaptureAccess(registry: ToolRegistry, request?: ModelRequest) {
  const submit = registry.resolve('asset_submit');
  const meta = request?.metadata;
  if (!submit || childAgentToolDenial(request,submit) || pluginCommandDeniesTool(request,submit.definition.name) ||
      (Array.isArray(meta?.disabledTools) && meta.disabledTools.includes(submit.definition.name)) ||
      meta?.teamEventTurn || meta?.agentThreadServiceTurn || meta?.toolExecutionPolicy === 'none')
    throw assetFailure('asset_unavailable');
}

/** Opt-in producer contract. Only admitted output arguments inside the execution workspace can become assets. */
export async function collectAssetOutputs(registry: ToolRegistry, ctx: AssetContext, result: unknown, input: unknown, receiptId: string, signal?: AbortSignal) {
  const library = libraries.get(registry);
  if (!library || !result || typeof result !== 'object' || !('_meta' in result)) return;
  const meta = result._meta as Record<string,unknown> | undefined;
  if (!meta || !Object.hasOwn(meta,'cardbush/asset_outputs')) return;
  const saved = [];
  try {
    const { actor,directory } = fileSource(ctx, library);
    const files = admittedOutputs(meta['cardbush/asset_outputs'],input,directory);
    if (files.some(file => file.purpose !== 'temporary')) requireCaptureAccess(registry,ctx.turn?.request);
    for (const [i,file] of files.entries()) {
      if (file.purpose === 'temporary') continue;
      saved.push(await library.captureOutput(basename(file.path),file.sha256,file.purpose === 'revision' ? file.base : undefined,
        actor,dirname(file.path),receiptId+':'+i,signal));
    }
    return { assets:saved };
  } catch (error) {
    return { assets:saved, error: error instanceof z.ZodError ? 'asset_output_invalid' : error instanceof Error ? error.message : 'asset_capture_failed' };
  }
}
