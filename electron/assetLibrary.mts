import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { ASSET_PREVIEW_PREFIX, assetRefSchema, type AssetRef, type DesktopAssetRequest } from '@cardbush/bush-protocol';
import { AssetLibrary, assetProjectScope } from '@cardbush/bush-runtime';

/** Selections are issued by the native picker. Renderer-supplied paths never authorize a read. */
export class DesktopAssetLibrary {
  private selection?: { token:string; paths:string[]; root:string; names:string[] };
  private previewTemp?: string;
  // Resolve only the host's own temporary directory. Windows TEMP can be an
  // 8.3 alias, while workspace authorization requires the full native path.
  private get previewParent() {
    return this.previewTemp ??= realpathSync.native(tmpdir());
  }
  private previewRoot?: string;
  private readonly previews = new Set<Promise<unknown>>();
  private readonly opened = new Map<string, AssetRef>();
  private previewKey(target:string) {
    const path = resolve(target);
    return process.platform === 'win32' ? path.toLowerCase() : path;
  }
  private readonly shutdown = new AbortController();
  constructor(private library: AssetLibrary) {}
  async dispose() {
    this.shutdown.abort();
    await Promise.allSettled(this.previews);
    this.opened.clear();
    if (!this.previewRoot) return;
    await rm(this.previewRoot,{recursive:true,force:true,maxRetries:4});
    this.previewRoot = undefined;
  }
  async command(input: DesktopAssetRequest, pick: (folder:boolean) => Promise<string[]>) {
    switch (input.action) {
      case 'search': { const {action:_,...query} = input; return this.library.search(query, undefined, 'exact'); }
      case 'categories': return this.library.categories(z.string().min(1).max(4096).parse(input.project));
      case 'saveCategory': { const {action:_,...fields} = input; return this.library.saveCategory(fields); }
      case 'categorize': { const {action:_,...fields} = input; return this.library.categorize(fields); }
      case 'inspect': {
        const ref = assetRefSchema.partial({version:true}).parse({asset_id:input.asset_id,version:input.version});
        return this.library.get(ref.asset_id,ref.version);
      }
      case 'preview': return this.library.preview(input.asset_id,input.version,input.thumbnail);
      case 'open': {
        this.shutdown.signal.throwIfAborted();
        const ref = assetRefSchema.parse({asset_id:input.asset_id,version:input.version});
        this.previewRoot ??= mkdtempSync(join(this.previewParent,ASSET_PREVIEW_PREFIX));
        const preview = this.library.openFile(ref,this.previewRoot,input.path,this.shutdown.signal);
        this.previews.add(preview);
        try {
          const target = await preview;
          this.opened.set(this.previewKey(target),ref);
          return target;
        } finally { this.previews.delete(preview); }
      }
      case 'previewReference': {
        this.shutdown.signal.throwIfAborted();
        if (!isAbsolute(input.target)) return null;
        const key = this.previewKey(input.target), ref = this.opened.get(key);
        if (!ref || !this.previewRoot) {
          if ([this.previewParent, tmpdir()].some(parent => key.startsWith(this.previewKey(join(parent,ASSET_PREVIEW_PREFIX)))))
            throw Error('asset_selection_expired');
          return null;
        }
        const pending = this.library.previewReference(ref,this.previewRoot,input.target,this.shutdown.signal);
        this.previews.add(pending);
        try { return await pending; } finally { this.previews.delete(pending); }
      }
      case 'remove': return this.library.remove(assetRefSchema.parse({asset_id:input.asset_id,version:input.version}));
      case 'select': {
        const selected = await pick(false);
        if (!selected.length) return null;
        if (input.selection && input.selection !== this.selection?.token) throw Error('asset_selection_expired');
        const paths = [...new Set([...(input.selection ? this.selection!.paths : []),...selected])];
        let root = dirname(paths[0]);
        for (const path of paths) {
          let child = relative(root,path);
          if (isAbsolute(child)) throw Error('asset_invalid_manifest');
          while (child === '..' || child.startsWith('..'+sep)) { root = dirname(root); child = relative(root,path); }
        }
        const names = paths.map(path => relative(root,path).split(sep).join('/'));
        this.selection = {token:randomUUID(),paths,root,names};
        return {selection:this.selection.token,files:names};
      }
      case 'replace':
      case 'import': {
        const files = this.selection;
        if (!files || input.selection !== files.token) throw Error('asset_selection_expired');
        if (input.action === 'replace') {
          const ref = assetRefSchema.parse({asset_id:input.asset_id,version:input.version});
          return this.library.replace(ref,files.names,input.entry,files.root,files.token);
        }
        const project = z.string().max(4096).parse(input.project);
        const originalAuthor = z.string().trim().max(300).default('').parse(input.originalAuthor);
        const result = await this.library.submit({name:input.name,description:input.description,entry:input.entry,
          files:files.names,shared:input.shared,category_id:input.category_id},{scope: project ? assetProjectScope(project) : 'desktop',project,creator:'user',originalAuthor,session:'desktop'},
        files.root,files.token);
        return result;
      }
      case 'edit': {
        const payload = z.object({description:z.string().max(2000),tags:z.array(z.string().min(1).max(80)).max(32),shared:z.boolean()}).parse(input);
        return this.library.edit(assetRefSchema.parse({asset_id:input.asset_id,version:input.version}),payload.description,payload.tags,payload.shared,input.name);
      }
      case 'checkout': {
        const [directory] = await pick(true);
        if (!directory) return null;
        return this.library.checkout(assetRefSchema.parse({asset_id:input.asset_id,version:input.version}),
          {scope:assetProjectScope(directory),project:directory,creator:'user',session:'desktop',libraryOwner:true},directory);
      }
      default: throw Error('asset_invalid_request');
    }
  }
}
