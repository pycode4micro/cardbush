import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AssetCategory } from '@cardbush/bush-protocol';

// Categories organize catalog entries independently of their immutable revisions.
export const categoryTables = `
  CREATE TABLE IF NOT EXISTS asset_categories(id TEXT PRIMARY KEY, scope TEXT NOT NULL, parent_id TEXT REFERENCES asset_categories(id), name TEXT NOT NULL, name_key TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS category_siblings ON asset_categories(scope,ifnull(parent_id,''),name_key);
  CREATE INDEX IF NOT EXISTS category_children ON asset_categories(parent_id);
  CREATE TABLE IF NOT EXISTS asset_placement(asset_id TEXT PRIMARY KEY REFERENCES assets(id), category_id TEXT NOT NULL REFERENCES asset_categories(id));
  CREATE INDEX IF NOT EXISTS category_assets ON asset_placement(category_id);`;

export const categorySubtree = `WITH RECURSIVE branch(id) AS (
  SELECT id FROM asset_categories WHERE id=? UNION ALL
  SELECT child.id FROM asset_categories child JOIN branch ON child.parent_id=branch.id
) SELECT id FROM branch`;

export function requireCategory(db:DatabaseSync, scope:string, id:string) {
  if (!db.prepare('SELECT 1 FROM asset_categories WHERE scope=? AND id=?').get(scope,id)) throw Error('asset_category_unavailable');
}

export function categoryPath(db:DatabaseSync, id:string) {
  return db.prepare(`WITH RECURSIVE ancestors(id,parent_id,name,depth) AS (
    SELECT id,parent_id,name,0 FROM asset_categories WHERE id=? UNION ALL
    SELECT c.id,c.parent_id,c.name,a.depth+1 FROM asset_categories c JOIN ancestors a ON c.id=a.parent_id
  ) SELECT name FROM ancestors ORDER BY depth DESC`).all(id).map(row=>String(row.name));
}

export function saveCategory(db:DatabaseSync, scope:string, input:{id?:string; parent_id:string|null; name:string}):AssetCategory {
  const {id, parent_id} = input;
  if (parent_id) requireCategory(db,scope,parent_id);
  if (id) {
    requireCategory(db,scope,id);
    if (parent_id && db.prepare('SELECT 1 WHERE ? IN ('+categorySubtree+')').get(parent_id,id)) throw Error('asset_category_cycle');
  }
  const name = input.name.normalize('NFC'), key = name.toLowerCase();
  const sibling = db.prepare('SELECT id FROM asset_categories WHERE scope=? AND parent_id IS ? AND name_key=?').get(scope,parent_id,key);
  if (sibling && sibling.id !== id) throw Error('asset_category_duplicate');
  const category = {id:id ?? randomUUID(), parent_id, name};
  db.prepare(`INSERT INTO asset_categories(id,scope,parent_id,name,name_key) VALUES(?,?,?,?,?) ON CONFLICT(id)
    DO UPDATE SET parent_id=excluded.parent_id,name=excluded.name,name_key=excluded.name_key`).run(category.id,scope,parent_id,name,key);
  return category;
}

export function placeAsset(db:DatabaseSync, assetId:string, categoryId:string|null) {
  if (categoryId === null) db.prepare('DELETE FROM asset_placement WHERE asset_id=?').run(assetId);
  else db.prepare('INSERT INTO asset_placement VALUES(?,?) ON CONFLICT(asset_id) DO UPDATE SET category_id=excluded.category_id').run(assetId,categoryId);
}

export function listCategories(db:DatabaseSync, scope:string, children?:{parent_id?:string|null; offset:number; limit:number}, sharedOnly=false) {
  // Other projects can browse only the ancestors of currently shared assets.
  const cte = sharedOnly ? `WITH RECURSIVE visible(id) AS (
    SELECT p.category_id FROM asset_placement p JOIN assets a ON a.id=p.asset_id WHERE a.scope=? AND a.shared=1
    UNION SELECT c.parent_id FROM asset_categories c JOIN visible v ON v.id=c.id WHERE c.parent_id IS NOT NULL
  ) ` : '';
  const args:(string|number|null)[] = sharedOnly ? [scope,scope] : [scope];
  let sql = cte+'SELECT id,parent_id,name FROM asset_categories WHERE scope=?';
  if (sharedOnly) sql += ' AND id IN (SELECT id FROM visible)';
  if (children) { sql += ' AND parent_id IS ?'; args.push(children.parent_id ?? null); }
  sql += ' ORDER BY name_key,id';
  if (children) { sql += ' LIMIT ? OFFSET ?'; args.push(children.limit+1,children.offset); }
  return db.prepare(sql).all(...args) as AssetCategory[];
}
