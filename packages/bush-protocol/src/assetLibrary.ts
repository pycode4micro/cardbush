import { z } from 'zod';

export const assetRefSchema = z.object({ asset_id: z.string().uuid(), version: z.number().int().positive() }).strict();
export type AssetRef = z.infer<typeof assetRefSchema>;
export const assetQuerySchema = z.object({
  query: z.string().max(500).optional(), project: z.string().max(4096).optional(),
  creator: z.string().max(300).optional(), kind: z.string().max(80).optional(),
  offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(40),
}).strict();
export const assetSubmissionSchema = z.object({
  name: z.string().trim().min(1).max(200), description: z.string().trim().max(2000).default(''),
  kind: z.string().trim().max(80).optional(), tags: z.array(z.string().trim().min(1).max(80)).max(32).default([]),
  entry: z.string().min(1).max(1024), files: z.array(z.string().min(1).max(1024)).min(1).max(2048),
  preview: z.string().max(1024).optional(), engine: z.string().trim().max(120).optional(),
  base: assetRefSchema.optional(), derived_from: assetRefSchema.optional(),
  shared: z.boolean().optional(), submission_key: z.string().max(160).min(1).optional(),
}).strict();
export type AssetSubmission = z.infer<typeof assetSubmissionSchema>;
export type AssetFile = { path: string; sha256: string; bytes: number };
export interface AssetSummary extends AssetRef {
  name: string; description: string; kind: string; entry: string; project: string;
  creator: string; submittedBy: string; createdAt: string; updatedAt: string;
  shared: boolean; fileCount: number; tags: string[]; preview?: string; engine?: string;
}
export interface AssetDetail extends AssetSummary {
  files: AssetFile[]; sourceSession: string; derived_from?: AssetRef;
  versions: number[]; usedBy: Array<{ project: string; version: number }>;
}
export type AssetPage = { items: AssetSummary[]; nextOffset: number | null };

export type DesktopAssetRequest =
  | { action:'search'; query?: string; project?: string; creator?: string; kind?: string; offset?: number }
  | { action:'inspect'; asset_id:string; version?:number }
  | { action:'preview'; asset_id:string; version:number }
  | { action:'select'; selection?:string }
  | { action:'import'; selection:string; entry:string; name:string; description:string; originalAuthor?:string; project:string; shared:boolean }
  | { action:'edit'; asset_id:string; version:number; description:string; tags:string[]; shared:boolean }
  | { action:'checkout'; asset_id:string; version:number };
export type AssetSelection = { selection:string; files:string[] };
export type DesktopAssetResponse = {search:AssetPage; inspect:AssetDetail; preview:string|null; select:AssetSelection|null;
  import:AssetRef; edit:AssetRef; checkout:{entry:string}|null};
export type DesktopAssetApi = <T extends DesktopAssetRequest>(request:T) => Promise<DesktopAssetResponse[T['action']]>;
