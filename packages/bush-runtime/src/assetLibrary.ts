import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, linkSync, mkdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assetQuerySchema, assetSubmissionSchema, type AssetDetail, type AssetFile, type AssetPage, type AssetRef, type AssetSubmission, type AssetSummary } from '@cardbush/bush-protocol';
import { openWorkspaceFile, withWorkspaceFileAccess, writeWorkspaceFile } from './workspaceFileAccess.js';
import { isWithin, normalizeIdentity } from './workspaceAccessPolicy.js';

export interface AssetActor { scope: string; unassignedScope?: string; project: string; creator: string; session: string; originalAuthor?: string; libraryOwner?: true }
export const assetProjectScope = (project: string) => 'project:' + normalizeIdentity(project);
export const assetFailure = (code: string) => Object.assign(new Error(code), { code });
type Revision = { summary: AssetSummary; files: AssetFile[]; sourceSession: string; derived_from?: AssetRef };
type Row = { id: string; scope: string; shared: number; current: number; project: string };
function searchText(s: AssetSummary) {
  return [s.name,s.entry,s.description,s.kind,s.project,s.creator,s.engine,...s.tags].join(' ').toLowerCase();
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const denied = () => assetFailure('asset_unavailable');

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
      db.exec(`PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY, scope TEXT NOT NULL, shared INTEGER NOT NULL, current INTEGER NOT NULL, summary TEXT NOT NULL, search TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS revisions(id TEXT NOT NULL, version INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(id,version));
        CREATE TABLE IF NOT EXISTS receipts(key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS uses(id TEXT NOT NULL, version INTEGER NOT NULL, scope TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY(id,version,scope));
        CREATE TABLE IF NOT EXISTS project_bindings(scope TEXT PRIMARY KEY, project TEXT NOT NULL);`);
      return operation(db);
    } finally { db.close(); }
  }
  private row(db: DatabaseSync, id: string, actor?: AssetActor): Row {
    const row = db.prepare("SELECT id,scope,shared,current,json_extract(summary,'$.project') AS project FROM assets WHERE id=?").get(id) as Row | undefined;
    if (!row || actor && !actor.libraryOwner && row.scope !== actor.scope && row.scope !== actor.unassignedScope && !row.shared) throw denied();
    return row;
  }
  private revision(db: DatabaseSync, ref: AssetRef): Revision {
    const row = db.prepare('SELECT record FROM revisions WHERE id=? AND version=?').get(ref.asset_id, ref.version);
    if (!row) throw denied();
    return JSON.parse(String(row.record));
  }
  search(raw: unknown, actor?: AssetActor, projectMatch: 'text' | 'exact' = 'text'): AssetPage {
    const q = assetQuerySchema.parse(raw), where: string[] = [], args: (string | number)[] = [];
    if (actor) { where.push('(scope IN (?,?) OR shared=1)'); args.push(actor.scope, actor.unassignedScope ?? actor.scope); }
    for (const term of q.query?.toLowerCase().trim().split(/\s+/).filter(Boolean) ?? []) {
      where.push('instr(search,?)>0'); args.push(term);
    }
    for (const key of ['project', 'creator', 'kind'] as const) if (q[key]) {
      if (key === 'project' && projectMatch === 'exact') {
        where.push('scope=?'); args.push(assetProjectScope(q[key]!));
      } else {
        where.push(`instr(lower(json_extract(summary,'$.${key}')),lower(?))>0`); args.push(q[key]!);
      }
    }
    return this.db(db => {
      const rows = db.prepare('SELECT summary,shared FROM assets ' + (where.length ? 'WHERE ' + where.join(' AND ') : '') +
        " ORDER BY json_extract(summary,'$.updatedAt') DESC,id LIMIT ? OFFSET ?").all(...args,q.limit+1,q.offset);
      return { items: rows.slice(0,q.limit).map(row => ({ ...JSON.parse(String(row.summary)), shared: !!row.shared })),
        nextOffset: rows.length > q.limit ? q.offset + q.limit : null };
    });
  }
  get(id: string, version?: number, actor?: AssetActor): AssetDetail {
    return this.db(db => {
      const row = this.row(db, id, actor), record = this.revision(db, { asset_id: id, version: version ?? row.current });
      const external = Boolean(actor && !actor.libraryOwner && actor.scope !== row.scope && actor.unassignedScope !== row.scope);
      if (external && !record.summary.shared) throw denied();
      return { ...record.summary, project: row.project, files: record.files, sourceSession: record.sourceSession,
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
  edit(ref: AssetRef, description: string, tags: string[], shared: boolean) {
    return this.db(db => {
      db.exec('BEGIN IMMEDIATE');
      const row = this.row(db,ref.asset_id);
      if (row.current !== ref.version) throw assetFailure('asset_version_conflict');
      const revision = this.revision(db,ref);
      const version = ref.version + 1;
      const summary = { ...revision.summary,project:row.project,version,description,tags,shared,submittedBy:'user',updatedAt:new Date().toISOString() };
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
      return { asset_id: String(saved.id), version: Number(saved.version) };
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
          db.prepare('INSERT INTO revisions VALUES(?,?,?)').run(id,version,JSON.stringify({ summary,files,sourceSession: actor.session,derived_from: input.derived_from }));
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
    const paths = detail.files.map(file => join(target,portablePath(file.path)));
    await withWorkspaceFileAccess(paths,true,async () => {
      for (const [i,path] of paths.entries()) {
        signal?.throwIfAborted();
        if (await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
          const handle = await openWorkspaceFile(path), hash = createHash('sha256');
          try { for await (const bytes of handle.createReadStream({ autoClose:false, signal })) hash.update(bytes); }
          finally { await handle.close(); }
          if (hash.digest('hex') !== detail.files[i].sha256) throw assetFailure('asset_checkout_modified');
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
    this.db(db => db.prepare('INSERT OR IGNORE INTO uses VALUES(?,?,?,?)').run(ref.asset_id,ref.version,actor.scope,actor.project));
    return { ...ref, directory: target, entry: join(target,detail.entry), files: detail.fileCount };
  }
  async preview(id: string, version: number) {
    const detail = this.get(id,version);
    const file = detail.files.find(f => f.path === (detail.preview || detail.entry));
    if (!file || file.bytes > 8*1024*1024 || !/\.(png|jpe?g|webp|gif)$/i.test(file.path)) return null;
    const data = await readFile(join(this.root,'blobs',file.sha256));
    const mime = extname(file.path).slice(1).toLowerCase().replace('jpg','jpeg');
    return 'data:image/'+mime+';base64,'+data.toString('base64');
  }
}
