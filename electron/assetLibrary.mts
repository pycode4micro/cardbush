import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { z } from 'zod';
import { assetRefSchema, type DesktopAssetRequest } from '@cardbush/bush-protocol';
import { AssetLibrary, assetProjectScope } from '@cardbush/bush-runtime';

/** Selections are issued by the native picker. Renderer-supplied paths never authorize a read. */
export class DesktopAssetLibrary {
  private selection?: { token:string; paths:string[]; root:string; names:string[] };
  constructor(private library: AssetLibrary) {}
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
      case 'import': {
        const files = this.selection;
        if (!files || input.selection !== files.token) throw Error('asset_selection_expired');
        const project = z.string().max(4096).parse(input.project);
        const originalAuthor = z.string().trim().max(300).default('').parse(input.originalAuthor);
        const result = await this.library.submit({name:input.name,description:input.description,entry:input.entry,
          files:files.names,shared:input.shared,category_id:input.category_id},{scope: project ? assetProjectScope(project) : 'desktop',project,creator:'user',originalAuthor,session:'desktop'},
        files.root,files.token);
        return result;
      }
      case 'edit': {
        const payload = z.object({description:z.string().max(2000),tags:z.array(z.string().min(1).max(80)).max(32),shared:z.boolean()}).parse(input);
        return this.library.edit(assetRefSchema.parse({asset_id:input.asset_id,version:input.version}),payload.description,payload.tags,payload.shared);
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
