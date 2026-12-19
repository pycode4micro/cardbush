import { z } from 'zod';

export const assetRefSchema = z.object({ asset_id: z.string().uuid(), version: z.number().int().positive() }).strict();
export type AssetRef = z.infer<typeof assetRefSchema>;
export type AssetPreviewReference = { asset: AssetRef; path: string; sha256: string };
export const ASSET_PREVIEW_PREFIX = 'cardbush-asset-preview-';

// Parallel to the producer's output paths. A revision always pins the exact
// version the agent edited; a path or file name never identifies an asset.
export const assetOutputIntentSchema = z.union([
  z.object({ purpose: z.enum(['temporary', 'delivery']) }).strict(),
  z.object({ purpose: z.literal('revision'), base: assetRefSchema }).strict(),
]);
export const assetOutputIntentsSchema = z.array(assetOutputIntentSchema).min(1).max(128);
export type AssetOutputIntent = z.infer<typeof assetOutputIntentSchema>;
const categoryId = z.string().uuid();
const categoryProject = z.string().min(1).max(4096);
const paging = {
  offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(40),
};
export type AssetCategory = { id: string; parent_id: string | null; name: string };
export const assetCategoryBrowseSchema = z.object({
  action: z.literal('categories'), project: categoryProject.optional(), parent_id: categoryId.nullable().optional(), ...paging,
}).strict();
export const assetCategoryChangeSchema = z.object({
  project: categoryProject, id: categoryId.optional(), parent_id: categoryId.nullable(),
  name: z.string().trim().min(1).max(100).regex(/^[^/\\\u0000-\u001f]+$/),
}).strict();
export const assetCategorizeSchema = z.object({
  project: categoryProject, category_id: categoryId.nullable(),
  assets: z.array(assetRefSchema.extend({ category_id: categoryId.nullable() })).min(1),
}).strict();
const mediaType = z.enum(['image','model','document','audio','video','other']);
export type AssetMediaType = z.infer<typeof mediaType>;
export const assetQuerySchema = z.object({
  query: z.string().max(500).optional(), project: z.string().max(4096).optional(),
  creator: z.string().max(300).optional(), kind: z.string().max(80).optional(),
  media_type: mediaType.optional(), category_id: categoryId.nullable().optional(), ...paging,
}).strict();
export const assetSubmissionSchema = z.object({
  name: z.string().trim().min(1).max(200), description: z.string().trim().max(2000).default(''),
  kind: z.string().trim().max(80).optional(), tags: z.array(z.string().trim().min(1).max(80)).max(32).default([]),
  entry: z.string().min(1).max(1024), files: z.array(z.string().min(1).max(1024)).min(1).max(2048),
  preview: z.string().max(1024).optional(), engine: z.string().trim().max(120).optional(),
  base: assetRefSchema.optional(), derived_from: assetRefSchema.optional(),
  category_id: categoryId.nullable().optional(),
  shared: z.boolean().optional(), submission_key: z.string().max(160).min(1).optional(),
}).strict();
export type AssetSubmission = z.infer<typeof assetSubmissionSchema>;
export type AssetFile = { path: string; sha256: string; bytes: number };
export interface AssetSummary extends AssetRef {
  category_id?: string | null;
  name: string; description: string; kind: string; entry: string; project: string;
  creator: string; submittedBy: string; createdAt: string; updatedAt: string;
  shared: boolean; fileCount: number; tags: string[]; preview?: string; engine?: string;
}
export interface AssetDetail extends AssetSummary {
  category_path: string[];
  files: AssetFile[]; sourceSession: string; derived_from?: AssetRef;
  versions: number[]; usedBy: Array<{ project: string; version: number }>;
}
export interface AssetSearchHit extends AssetSummary {
  media_type: AssetMediaType;
  matched_paths?: string[];
  more_matched_paths?: true;
}
export type AssetPage = { items: AssetSearchHit[]; nextOffset: number | null };

export type DesktopAssetRequest =
  | { action:'search'; query?: string; project?: string; creator?: string; kind?: string; media_type?: AssetMediaType; offset?: number; category_id?:string|null }
  | { action:'categories'; project:string }
  | ({ action:'saveCategory' } & z.infer<typeof assetCategoryChangeSchema>)
  | ({ action:'categorize' } & z.infer<typeof assetCategorizeSchema>)
  | { action:'inspect'; asset_id:string; version?:number }
  | { action:'preview'; asset_id:string; version:number; thumbnail?:boolean }
  | { action:'select'; selection?:string }
  | { action:'import'; selection:string; entry:string; name:string; description:string; originalAuthor?:string; project:string; shared:boolean; category_id?:string|null }
  | ({ action:'open'; path?:string } & AssetRef)
  | { action:'previewReference'; target:string }
  | ({ action:'remove' } & AssetRef)
  | ({ action:'replace'; selection:string; entry:string } & AssetRef)
  | { action:'edit'; asset_id:string; version:number; name?:string; description:string; tags:string[]; shared:boolean }
  | { action:'checkout'; asset_id:string; version:number };
export type AssetSelection = { selection:string; files:string[] };
export type DesktopAssetResponse = {search:AssetPage; inspect:AssetDetail; preview:string|null; select:AssetSelection|null;
  categories:AssetCategory[]; saveCategory:AssetCategory; categorize:void;
  open:string; previewReference:AssetPreviewReference|null; remove:void; replace:AssetRef; import:AssetRef; edit:AssetRef; checkout:{entry:string}|null};
export type DesktopAssetApi = <T extends DesktopAssetRequest>(request:T) => Promise<DesktopAssetResponse[T['action']]>;
