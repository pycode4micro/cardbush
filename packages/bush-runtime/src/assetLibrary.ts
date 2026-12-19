import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, linkSync, mkdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assetCategoryBrowseSchema, assetCategoryChangeSchema, assetCategorizeSchema, assetQuerySchema, assetSubmissionSchema, type AssetDetail, type AssetFile, type AssetPage, type AssetRef, type AssetSubmission, type AssetSummary } from '@cardbush/bush-protocol';
import { categoryPath, categorySubtree, categoryTables, listCategories, placeAsset, requireCategory, saveCategory } from './assetCategories.js';
import { assetMediaType, ensureAssetPaths, pathKey, replaceAssetPaths } from './assetCatalogSearch.js';
import { openWorkspaceFile, withWorkspaceFileAccess, writeWorkspaceFile } from './workspaceFileAccess.js';
import { isWithin, normalizeIdentity } from './workspaceAccessPolicy.js';

export interface AssetActor { scope: string; unassignedScope?: string; project: string; creator: string; session: string; originalAuthor?: string; libraryOwner?: true }
export const assetProjectScope = (project: string) => 'project:' + normalizeIdentity(project);
export const assetFailure = (code: string) => Object.assign(new Error(code), { code });
type Revision = { summary: AssetSummary; files: AssetFile[]; sourceSession: string; derived_from?: AssetRef };
type Row = { id: string; scope: string; shared: number; current: number; project: string; category_id:string|null };
function searchText(s: AssetSummary) {
  return [s.name,s.entry,s.description,s.kind,s.project,s.creator,s.engine,...s.tags].join(' ').toLowerCase();
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const denied = () => assetFailure('asset_unavailable');
const inLibrary = 'NOT EXISTS (SELECT 1 FROM removed_assets WHERE removed_assets.id=assets.id)';

function portablePath(path: string) {
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[<>:"\\|?*\x00-\x1f]/.test(part) ||
      /[ .]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw assetFailure('asset_invalid_path');
  return path;
}

function ensureManifest(input: AssetSubmission) {
  const names = new Set(input.files.map(path => portablePath(path).normalize('NFC').toLowerCase()));
  if (names.size !== input.files.length || !input.files.includes(input.entry) || input.preview && !input.files.includes(input.preview))
    throw assetFailure('asset_invalid_manifest');
  for (const path of names) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1))
      if (names.has(path.slice(0, i))) throw assetFailure('asset_invalid_manifest');
  }
}

/** Metadata transactions publish a whole manifest. Blob storage is private to this library. */
export class AssetLibrary {
  constructor(readonly root: string) {}
  private db<T>(operation: (db: DatabaseSync) => T) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(this.root, 'catalog.sqlite'));
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY, scope TEXT NOT NULL, shared INTEGER NOT NULL, current INTEGER NOT NULL, summary TEXT NOT NULL, search TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS removed_assets(id TEXT PRIMARY KEY REFERENCES assets(id));
        CREATE TABLE IF NOT EXISTS revisions(id TEXT NOT NULL, version INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(id,version));
        CREATE TABLE IF NOT EXISTS receipts(key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS uses(id TEXT NOT NULL, version INTEGER NOT NULL, scope TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY(id,version,scope));
        CREATE TABLE IF NOT EXISTS project_bindings(scope TEXT PRIMARY KEY, project TEXT NOT NULL);
        ${categoryTables}`);
      ensureAssetPaths(db);
      return operation(db);
    } finally { db.close(); }
  }
  private row(db: DatabaseSync, id: string, actor?: AssetActor, pinned = false): Row {
    const row = db.prepare("SELECT id,scope,shared,current,category_id,json_extract(summary,'$.project') AS project FROM assets LEFT JOIN asset_placement ON asset_id=id WHERE id=?" +
      (pinned ? '' : ' AND '+inLibrary)).get(id) as Row | undefined;
    if (!row || actor && !actor.libraryOwner && row.scope !== actor.scope && row.scope !== actor.unassignedScope && !row.shared) throw denied();
    return row;
  }
  private revision(db: DatabaseSync, ref: AssetRef): Revision {
    const row = db.prepare('SELECT record FROM revisions WHERE id=? AND version=?').get(ref.asset_id, ref.version);
    if (!row) throw denied();
    return JSON.parse(String(row.record));
  }
  categories(project:string) {
    return this.db(db=>listCategories(db,assetProjectScope(project)));
  }
  browseCategories(raw:unknown, actor:AssetActor) {
    const q = assetCategoryBrowseSchema.parse(raw);
    const scope = q.project ? assetProjectScope(q.project) : actor.scope;
    return this.db(db=>{
      const rows = listCategories(db,scope,q,scope !== actor.scope);
      return {items:rows.slice(0,q.limit), nextOffset:rows.length>q.limit ? q.offset+q.limit : null};
    });
  }
  saveCategory(raw:unknown) {
    const parsed = assetCategoryChangeSchema.safeParse(raw);
    if (!parsed.success) {
      if (parsed.error.issues.some(issue=>issue.path[0]==='name')) throw assetFailure('asset_category_invalid_name');
      throw parsed.error;
    }
    const input = parsed.data;
    return this.db(db=>{
      db.exec('BEGIN IMMEDIATE');
      const category = saveCategory(db,assetProjectScope(input.project),input);
      db.exec('COMMIT');
      return category;
    });
  }
  categorize(raw:unknown) {
    const {project,category_id,assets} = assetCategorizeSchema.parse(raw);
    const scope = assetProjectScope(project);
    this.db(db=>{
      db.exec('BEGIN IMMEDIATE');
      if (category_id) requireCategory(db,scope,category_id);
      for (const ref of assets) {
        const row = this.row(db,ref.asset_id);
        if (row.scope !== scope) throw denied();
        if (ref.version !== row.current) throw assetFailure('asset_version_conflict');
        if (row.category_id === category_id) continue;
        if (row.category_id !== ref.category_id) throw assetFailure('asset_placement_conflict');
        placeAsset(db,ref.asset_id,category_id);
      }
      db.exec('COMMIT');
    });
  }
  search(raw: unknown, actor?: AssetActor, projectMatch: 'text' | 'exact' = 'text'): AssetPage {
    const q = assetQuerySchema.parse(raw), where = [inLibrary], args: (string | number)[] = [];
    if (actor) { where.push('(scope IN (?,?) OR shared=1)'); args.push(actor.scope, actor.unassignedScope ?? actor.scope); }
    if (q.category_id === null) where.push('category_id IS NULL');
    else if (q.category_id) { where.push('category_id IN ('+categorySubtree+')'); args.push(q.category_id); }
    const terms = [...new Set(q.query?.toLowerCase().trim().split(/\s+/).filter(Boolean) ?? [])];
    for (const term of terms) {
      where.push('(instr(search,?)>0 OR EXISTS(SELECT 1 FROM asset_paths WHERE owner=assets.id AND instr(searchable,?)>0))');
      args.push(term,pathKey(term));
    }
    if (q.media_type) { where.push("asset_media_type(summary->>'$.entry',summary->>'$.kind')=?"); args.push(q.media_type); }
    for (const key of ['project', 'creator', 'kind'] as const) if (q[key]) {
      if (key === 'project' && projectMatch === 'exact') {
        where.push('scope=?'); args.push(assetProjectScope(q[key]!));
      } else {
        where.push(`instr(lower(json_extract(summary,'$.${key}')),lower(?))>0`); args.push(q[key]!);
      }
    }
    return this.db(db => {
      if (q.media_type) db.function('asset_media_type',{deterministic:true},(entry,kind)=>assetMediaType(String(entry),String(kind)));
      // The inner page applies visibility and all filters before pagination. Limit path evidence per hit;
      // callers can inspect the immutable manifest to see every dependency.
      const pageSql = 'SELECT id,summary,shared,category_id FROM assets LEFT JOIN asset_placement ON asset_id=id ' +
        'WHERE '+where.join(' AND ') + " ORDER BY summary->>'$.updatedAt' DESC,id LIMIT ? OFFSET ?";
      const matches = terms.length ? `, (SELECT json_group_array(path) FROM (
        SELECT asset_paths.path FROM asset_paths JOIN json_each(?) AS term ON instr(searchable,term.value)>0
        WHERE owner=page.id GROUP BY asset_paths.path ORDER BY count(*) DESC,asset_paths.path LIMIT 5)) AS hits` : '';
      const rows = db.prepare(`WITH page AS MATERIALIZED (${pageSql}) SELECT page.*${matches} FROM page ORDER BY summary->>'$.updatedAt' DESC,id`)
        .all(...args,q.limit+1,q.offset,...(terms.length ? [JSON.stringify(terms.map(pathKey))] : []));
      return { items: rows.slice(0,q.limit).map(row => {
        const summary: AssetSummary = JSON.parse(String(row.summary));
        const hits:string[] = row.hits ? JSON.parse(String(row.hits)) : [];
        return {...summary,media_type:assetMediaType(summary.entry,summary.kind),shared:!!row.shared,category_id:row.category_id as string|null,
          ...(hits.length ? {matched_paths:hits.slice(0,4)} : {}),...(hits.length>4 ? {more_matched_paths:true as const} : {})};
      }),
        nextOffset: rows.length > q.limit ? q.offset + q.limit : null };
    });
  }
  get(id: string, version?: number, actor?: AssetActor): AssetDetail {
    return this.db(db => {
      const row = this.row(db, id, actor, version !== undefined), record = this.revision(db, { asset_id: id, version: version ?? row.current });
      const external = Boolean(actor && !actor.libraryOwner && actor.scope !== row.scope && actor.unassignedScope !== row.scope);
      if (external && !record.summary.shared) throw denied();
      return { ...record.summary, project: row.project, category_id:row.category_id, category_path:row.category_id ? categoryPath(db,row.category_id) : [], files: record.files, sourceSession: record.sourceSession,
        ...(record.derived_from ? {derived_from:record.derived_from} : {}),
        versions: db.prepare("SELECT version FROM revisions WHERE id=? AND (?=0 OR json_extract(record,'$.summary.shared')=1) ORDER BY version DESC")
          .all(id,Number(external)).map(r => Number(r.version)),
        usedBy: db.prepare('SELECT project,version FROM uses WHERE id=? AND (? IS NULL OR scope=?) ORDER BY project,version').all(id,actor?.scope ?? null,actor?.scope ?? null)
          .map(r => ({ project: String(r.project), version: Number(r.version) })) };
    });
  }
  boundProject(scope: string) {
    return this.db(db => db.prepare('SELECT project FROM project_bindings WHERE scope=?').get(scope)?.project as string | undefined);
  }
  assignProject(sourceScope: string, bindingScope: string, project: string, assets: AssetRef[]) {
    const targetScope = assetProjectScope(project);
    return this.db(db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const update = db.prepare('UPDATE assets SET scope=?,summary=?,search=? WHERE id=?');
        for (const ref of assets) {
          const row = this.row(db, ref.asset_id);
          if (row.scope !== sourceScope && row.scope !== targetScope) throw denied();
          if (row.current !== ref.version) throw assetFailure('asset_version_conflict');
          if (row.scope === targetScope) continue;
          placeAsset(db,ref.asset_id,null);
          const { summary } = this.revision(db, ref);
          const assigned = { ...summary, project };
          update.run(targetScope, JSON.stringify(assigned), searchText(assigned), ref.asset_id);
        }
        db.prepare('INSERT INTO project_bindings VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET project=excluded.project')
          .run(bindingScope, project);
        db.exec('COMMIT');
        return { project, assets };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    });
  }
  // Retire the catalog entry without invalidating pinned revisions or deleting shared blobs.
  remove(ref: AssetRef) {
    this.db(db => {
      db.exec('BEGIN IMMEDIATE');
      const row = this.row(db,ref.asset_id);
      if (row.current !== ref.version) throw assetFailure('asset_version_conflict');
      placeAsset(db,ref.asset_id,null);
      db.prepare('INSERT INTO removed_assets VALUES(?)').run(ref.asset_id);
      db.exec('COMMIT');
    });
  }
  private replacement(ref: AssetRef, files: string[], entry: string, actor?: AssetActor) {
    const prior = this.get(ref.asset_id,ref.version,actor);
    // One producer output cannot authorize sharing or describe a complete bundle.
    if (actor && (prior.shared || prior.fileCount !== 1)) throw assetFailure('asset_explicit_submission_required');
    return {base:ref, files, entry, name:prior.name, description:prior.description, tags:prior.tags,
      kind:extname(prior.entry) === extname(entry) ? prior.kind : undefined, engine:prior.engine,
      preview:prior.preview && files.includes(prior.preview) ? prior.preview : undefined};
  }
  replace(ref: AssetRef, files: string[], entry: string, directory: string, operationId: string) {
    const {scope,project} = this.db(db => this.row(db,ref.asset_id));
    return this.submit(this.replacement(ref,files,entry),
      {scope,project,creator:'user',session:'desktop'},directory,operationId);
  }
  captureOutput(entry: string, sha256: string, base: AssetRef | undefined, actor: AssetActor, directory: string, operationId: string, signal?: AbortSignal) {
    const input = base ? this.replacement(base,[entry],entry,actor) : {name:entry,entry,files:[entry]};
    return this.submit(input,actor,directory,operationId,signal,new Map([[entry,sha256]]));
  }
  edit(ref: AssetRef, description: string, tags: string[], shared: boolean, name?: string) {
    return this.db(db => {
      db.exec('BEGIN IMMEDIATE');
      const row = this.row(db,ref.asset_id);
      if (row.current !== ref.version) throw assetFailure('asset_version_conflict');
      const revision = this.revision(db,ref);
      const version = ref.version + 1;
      const summary = { ...revision.summary, name:name === undefined ? revision.summary.name : assetSubmissionSchema.shape.name.parse(name),
        project:row.project,version,description,tags,shared,submittedBy:'user',updatedAt:new Date().toISOString() };
      db.prepare('UPDATE assets SET current=?,shared=?,summary=?,search=? WHERE id=?')
        .run(version,Number(shared),JSON.stringify(summary),searchText(summary),ref.asset_id);
      db.prepare('INSERT INTO revisions(id,version,record) VALUES(?,?,?)')
        .run(ref.asset_id,version,JSON.stringify({...revision,summary}));
      db.exec('COMMIT');
      return {asset_id:ref.asset_id,version};
    });
  }
  async submit(raw: unknown, actor: AssetActor, directory: string, operationId: string, signal?: AbortSignal, expected?: ReadonlyMap<string,string>) {
    const input = assetSubmissionSchema.parse(raw);
    ensureManifest(input);
    const key = digest(JSON.stringify([actor.scope, actor.session, input.submission_key ?? operationId]));
    const fingerprint = digest(JSON.stringify([resolve(directory),input]));
    const previous = (db: DatabaseSync): AssetRef | undefined => {
      const saved = db.prepare('SELECT * FROM receipts WHERE key=?').get(key);
      if (!saved) return;
      if (saved.fingerprint !== fingerprint) throw assetFailure('asset_submission_key_conflict');
      const ref = { asset_id: String(saved.id), version: Number(saved.version) };
      if (expected && this.revision(db,ref).files.some(file => expected.get(file.path) !== file.sha256))
        throw assetFailure('asset_submission_key_conflict');
      return ref;
    };
    const replay = this.db(previous);
    if (replay) return replay;
    const sources = input.files.map(path => resolve(directory, path));
    if (sources.some(path => isWithin(this.root,path))) throw denied();
    const blobDir = join(this.root,'blobs');
    await mkdir(blobDir,{ recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(this.root,'stage-'));
    try {
      const files: AssetFile[] = [];
      await withWorkspaceFileAccess(sources,false,async () => {
        for (const [i,path] of sources.entries()) {
          const file = await openWorkspaceFile(path);
          try {
            const before = await file.stat({ bigint: true }) as BigIntStats;
            const hash = createHash('sha256'); let bytes = 0;
            const destination = await open(join(stage,String(i)),'wx',0o600);
            try {
              for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
                signal?.throwIfAborted(); bytes += chunk.length; hash.update(chunk); await destination.writeFile(chunk);
              }
              await destination.sync();
            } finally { await destination.close(); }
            const after = await file.stat({ bigint: true }) as BigIntStats, sha256 = hash.digest('hex');
            if (before.size !== BigInt(bytes) || after.size !== before.size || before.mtimeNs !== after.mtimeNs ||
                expected && expected.get(input.files[i]) !== sha256) throw assetFailure('asset_source_changed');
            // Another sandbox reader can change the file's ACL (and ctime) on Windows.
            // Verify the bytes on the pinned handle before accepting a metadata-only change.
            if (before.ctimeNs !== after.ctimeNs) {
              if (!('verifyRevision' in file)) throw assetFailure('asset_source_changed');
              await file.verifyRevision(sha256);
            }
            files.push({ path: input.files[i], sha256, bytes });
          } finally { await file.close(); }
        }
      },{ signal });
      return this.db(db => {
        const linked: string[] = [];
        db.exec('BEGIN IMMEDIATE');
        try {
          const saved = previous(db);
          if (saved) { db.exec('COMMIT'); return saved; }
          signal?.throwIfAborted();
          if (input.category_id) requireCategory(db,actor.scope,input.category_id);
          const id = input.base?.asset_id ?? randomUUID(), version = (input.base?.version ?? 0) + 1;
          let prior: AssetSummary | undefined;
          if (input.base) {
            const row = this.row(db,id,actor);
            if (row.scope !== actor.scope) throw denied();
            if (row.current !== input.base.version) throw assetFailure('asset_version_conflict');
            prior = { ...this.revision(db,input.base).summary, shared: !!row.shared };
          }
          if (input.derived_from) {
            const parent = this.row(db,input.derived_from.asset_id,actor);
            const revision = this.revision(db,input.derived_from);
            if (parent.scope !== actor.scope && !revision.summary.shared) throw denied();
          }
          const now = new Date().toISOString();
          const summary: AssetSummary = { asset_id: id, version, name: input.name, description: input.description, entry: input.entry,
            kind: input.kind || extname(input.entry).slice(1).toLowerCase() || 'file', project: actor.project,
            creator: prior?.creator ?? actor.originalAuthor ?? actor.creator, submittedBy: actor.creator, createdAt: prior?.createdAt ?? now, updatedAt: now,
            shared: input.shared ?? prior?.shared ?? false, fileCount: files.length, tags: input.tags, preview: input.preview, engine: input.engine };
          const search = searchText(summary);
          db.prepare('INSERT INTO assets VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET shared=excluded.shared,current=excluded.current,summary=excluded.summary,search=excluded.search')
            .run(id,actor.scope,Number(summary.shared),version,JSON.stringify(summary),search);
          if (input.category_id !== undefined) placeAsset(db,id,input.category_id);
          db.prepare('INSERT INTO revisions VALUES(?,?,?)').run(id,version,JSON.stringify({ summary,files,sourceSession: actor.session,derived_from: input.derived_from }));
          replaceAssetPaths(db,id,files);
          db.prepare('INSERT INTO receipts VALUES(?,?,?,?)').run(key,fingerprint,id,version);
          for (const [i,file] of files.entries()) {
            const blob = join(blobDir,file.sha256);
            if (!existsSync(blob)) { linkSync(join(stage,String(i)),blob); linked.push(blob); }
          }
          db.exec('COMMIT'); return { asset_id: id, version };
        } catch (e) {
          try { for (const path of linked) unlinkSync(path); } finally { db.exec('ROLLBACK'); }
          throw e;
        }
      });
    } finally { await rm(stage,{ recursive: true, force: true }); }
  }
  async checkout(ref: AssetRef, actor: AssetActor, directory: string, signal?: AbortSignal) {
    const detail = this.get(ref.asset_id,ref.version,actor);
    const target = join(directory,'.cardbush-assets',ref.asset_id,'v'+ref.version);
    await this.materialize(detail,target,signal);
    this.db(db => db.prepare('INSERT OR IGNORE INTO uses VALUES(?,?,?,?)').run(ref.asset_id,ref.version,actor.scope,actor.project));
    return { ...ref, directory: target, entry: join(target,detail.entry), files: detail.fileCount };
  }
  async openFile(ref: AssetRef, directory: string, path?: string, signal?: AbortSignal) {
    const detail = this.get(ref.asset_id,ref.version);
    const file = path ?? detail.entry;
    if (!detail.files.some(item => item.path === file)) throw denied();
    // Keep relative dependencies intact without registering a checkout against a project.
    const target = join(directory,detail.asset_id,'v'+detail.version);
    await this.materialize(detail,target,signal);
    return join(target,file);
  }
  /** The desktop supplies the original open receipt, never a version inferred from a file name. */
  async previewReference(ref: AssetRef, directory: string, target: string, signal?: AbortSignal) {
    const file = this.db(db => {
      this.row(db,ref.asset_id);
      return this.revision(db,ref).files.find(item =>
        normalizeIdentity(join(directory,ref.asset_id,'v'+ref.version,portablePath(item.path))) === normalizeIdentity(target));
    });
    if (!file) throw denied();
    await withWorkspaceFileAccess([target],false,() => this.verifyCopy(target,file,signal),{signal});
    this.db(db => this.row(db,ref.asset_id));
    return {asset:{asset_id:ref.asset_id,version:ref.version},path:file.path,sha256:file.sha256};
  }
  private async verifyCopy(path: string, file: AssetFile, signal?: AbortSignal) {
    const handle = await openWorkspaceFile(path), hash = createHash('sha256');
    try { for await (const bytes of handle.createReadStream({ autoClose:false, signal })) hash.update(bytes); }
    finally { await handle.close(); }
    if (hash.digest('hex') !== file.sha256) throw assetFailure('asset_checkout_modified');
  }
  private async materialize(detail: AssetDetail, target: string, signal?: AbortSignal) {
    const paths = detail.files.map(file => join(target,portablePath(file.path)));
    await withWorkspaceFileAccess(paths,true,async () => {
      for (const [i,path] of paths.entries()) {
        signal?.throwIfAborted();
        if (await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
          await this.verifyCopy(path,detail.files[i],signal);
        } else {
          const hash = createHash('sha256'), file = detail.files[i], source = join(this.root,'blobs',file.sha256);
          async function* checked() {
            for await (const bytes of createReadStream(source,{ signal })) { hash.update(bytes); yield bytes as Buffer; }
            if (hash.digest('hex') !== file.sha256) throw assetFailure('asset_blob_corrupt');
          }
          await writeWorkspaceFile(path,checked(),{ flag:'wx' });
        }
      }
    },{ signal });
  }
  async preview(id: string, version: number, thumbnail = false) {
    const {summary,files} = this.db(db=>{
      this.row(db,id);
      return this.revision(db,{asset_id:id,version});
    });
    const file = files.find(f => f.path === (summary.preview || summary.entry));
    if (!file) return null;
    const path = join(this.root,'blobs',file.sha256);
    if (thumbnail || file.bytes>8*1024*1024 || !/\.(png|jpe?g|webp|gif)$/i.test(file.path)) {
      // Decode straight from the blob. Larger art sources never cross IPC at full resolution.
      if (file.bytes>64*1024*1024 || !/\.(png|jpe?g|webp|gif|tiff?|avif)$/i.test(file.path)) return null;
      const { default: sharp } = await import('sharp');
      try {
        const decoder = sharp(path,{limitInputPixels:32_000_000});
        if (!['png','jpeg','webp','gif','tiff','heif'].includes((await decoder.metadata()).format ?? '')) return null;
        const thumb = await decoder.autoOrient()
          .resize({width:320,height:220,fit:'inside',withoutEnlargement:true}).webp({quality:78}).toBuffer();
        return 'data:image/webp;base64,'+thumb.toString('base64');
      } catch { return null; } // A missing codec or invalid cover should still leave the asset browsable.
    }
    const data = await readFile(path);
    const mime = extname(file.path).slice(1).toLowerCase().replace('jpg','jpeg');
    return 'data:image/'+mime+';base64,'+data.toString('base64');
  }
}
