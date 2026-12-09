import { extname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AssetFile, AssetMediaType } from '@cardbush/bush-protocol';

const extensions: Record<Exclude<AssetMediaType,'other'>,string> = {
  image:'png apng jpg jpeg gif webp avif svg bmp ico tif tiff heic heif psd psb ai eps tga dds exr hdr ktx ktx2 kra ase aseprite',
  model:'obj fbx gltf glb blend dae abc stl ply usd usda usdc usdz step stp 3ds ma mb',
  document:'md markdown mdx txt text rtf pdf doc docx docm odt pages epub rst adoc xls xlsx xlsm xlsb xltx ods numbers csv tsv ppt pptx pptm odp key',
  audio:'wav mp3 aac m4a ogg oga opus flac aif aiff wma mid midi caf',
  video:'mp4 m4v mov webm ogv mkv avi mpeg mpg wmv flv m2ts',
};
const types = new Map<string,AssetMediaType>();
for (const [family,formats] of Object.entries(extensions)) {
  for (const format of [family,...formats.split(' ')]) types.set(format,family as AssetMediaType);
}
export function assetMediaType(entry:string, kind:string):AssetMediaType {
  return types.get(extname(entry).slice(1).toLowerCase()) ?? types.get(kind.toLowerCase()) ?? 'other';
}
export const pathKey = (path:string) => path.replaceAll('\\','/').normalize('NFC').toLowerCase();

// Index only the published manifest. Original paths are kept for exact checkout references.
export function ensureAssetPaths(db:DatabaseSync) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='asset_paths'");
  if (exists.get()) return;
  db.exec('BEGIN IMMEDIATE');
  if (!exists.get()) {
    db.function('asset_path_key',{deterministic:true},value=>pathKey(String(value)));
    db.exec(`CREATE TABLE asset_paths(owner TEXT NOT NULL REFERENCES assets(id), path TEXT NOT NULL, searchable TEXT NOT NULL,
        PRIMARY KEY(owner,path)) WITHOUT ROWID;
      INSERT INTO asset_paths
        SELECT a.id,f.value->>'$.path',asset_path_key(f.value->>'$.path')
        FROM assets a JOIN revisions r ON r.id=a.id AND r.version=a.current,json_each(r.record,'$.files') f;`);
  }
  db.exec('COMMIT');
}
export function replaceAssetPaths(db:DatabaseSync,id:string,files:AssetFile[]) {
  db.prepare('DELETE FROM asset_paths WHERE owner=?').run(id);
  const insert = db.prepare('INSERT INTO asset_paths(owner,path,searchable) VALUES(?,?,?)');
  for (const {path} of files) insert.run(id,path,pathKey(path));
}
