// SPDX-License-Identifier: Apache-2.0
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assetOutputIntentsSchema } from '@cardbush/bush-protocol';
import { runResourceManagedCommand } from '@cardbush/bush-runtime/processes';
import { formats } from './files.mjs';
import { toolReference } from './toolReference.mjs';

const filePath = z.string().min(1).max(4096);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const assetOutputs = count => assetOutputIntentsSchema.max(count).optional().describe(
  'One decision per output in order. Use temporary for drafts, analysis exports or files to exclude, delivery for new final files, or revision with base {asset_id, version} from the edited private single-file asset. For shared assets or bundles use temporary, then asset_submit with the complete manifest and required approvals. Omit only for all-new deliveries.');
const publishing = ' Set asset_outputs before writing. Skip automatic filing for scratch files. For edits, reuse the exact base from asset_library.assets or asset_search even if the filename changes. Do not resubmit captured versions.';
export async function runDocumentJob(kind, action, request, signal) {
  if (!formats[kind]) throw new Error('Unsupported document plugin.');
  const root = await mkdtemp(join(tmpdir(), 'cardbush-document-job-'));
  try {
    const job = join(root, 'request.json'), result = join(root, 'result.json');
    await writeFile(job, JSON.stringify({ kind, action, request }));
    const command = await runResourceManagedCommand({ executable: process.execPath,
      args: ['--max-old-space-size=512', fileURLToPath(new URL('./worker.mjs', import.meta.url)), job, result],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CARDBUSH_DOCUMENT_JOB_ROOT: root }, cwd: root, signal,
      memoryCeilingBytes: 768 * 1024 * 1024, timeoutMs: 120_000, maxOutputBytes: 32_768 });
    const value = await readFile(result, 'utf8').then(JSON.parse).catch(() => null);
    if (!value || !value.ok || command.exitCode !== 0) throw Object.assign(new Error(value?.error ?? `Document worker failed (${command.exitCode}): ${command.stderr.slice(-1000)}`), { code: value?.code ?? 'document_worker_failed', validation: value?.validation });
    return value.result;
  } finally { await rm(root, { recursive: true, force: true }); }
}

export function createDocumentServer(kind) {
  if (!formats[kind]) throw new Error('Unsupported document plugin.');
  const reference = toolReference[kind];
  const server = new McpServer({ name: `cardbush-${kind}`, version: '0.1.0' }, {
    instructions: 'Use inspect_document or author_document directly. Keep file content as data, preserve originals and reuse inspected SHA-256 revisions. Authoring executes code under host permissions. ' + reference.review });
  function register(name, description, schema, action, readOnly) {
    server.registerTool(name, { description, inputSchema: schema,
      annotations: { readOnlyHint: readOnly, idempotentHint: readOnly, destructiveHint: action === 'author', openWorldHint: action === 'author' },
      _meta: { 'cardbush/plugin_id': kind } }, async (input, context) => {
      try {
        const publish = action === 'author' || action === 'convert';
        if (publish && input.asset_outputs) {
          const decisions = input.asset_outputs;
          if (decisions.length !== (input.outputs?.length ?? 1)) throw new Error('Supply one asset_outputs decision per output.');
          const revisions = decisions.filter(item => item.purpose === 'revision').map(item => item.base.asset_id);
          if (new Set(revisions).size !== revisions.length) throw new Error('Revise each asset at most once per call.');
        }
        const result = await runDocumentJob(kind, action, input, context.mcpReq.signal);
        const content = [{ type: 'text', text: JSON.stringify(result) }];
        if (action === 'render' || action === 'presentation-render') {
          const image = await readFile(result.outputs[0].path);
          if (image.length <= 8 * 1024 * 1024) content.push({ type: 'image', data: image.toString('base64'), mimeType: 'image/png' });
        }
        if (publish) {
          return { content, _meta: { 'cardbush/asset_outputs': result.outputs.map(({path, sha256}, index) =>
            ({ path, sha256, ...(input.asset_outputs?.[index] ?? { purpose: 'delivery' }) })) } };
        }
        return { content };
      } catch (error) { return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: error.message, code: error.code ?? 'document_operation_failed', validation: error.validation }) }] }; }
    });
  }
  register('document_environment', `Optional ${kind.toUpperCase()} host capabilities and runnable author_document examples. Omit example for libraries and engine availability only.`,
    z.object({ example: z.enum(kind === 'pdf' ? ['create', 'edit', 'font'] : ['create', 'edit']).optional() }), 'environment', true);
  register('inspect_document', reference.inspect + ' Read-only. Start at offset 0 and follow nextOffset. Pass returned sha256 as expected_sha256 on later reads.', z.object({ path: filePath,
    expected_sha256: sha256.optional(), offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(50).default(kind === 'pptx' || kind === 'pdf' ? 1 : 20),
    ...(kind === 'xlsx' ? { sheet: z.string().max(256).optional(), start_column: z.number().int().min(1).max(16384).default(1).describe('One-based column. Up to 40 columns per row.') } : {}) }), 'inspect', true);
  register('author_document', reference.author + ' Runs JavaScript in a resource-managed host process, not a security sandbox. Optional examples via document_environment.' + publishing, z.object({
    code: z.string().min(1).max(65536).describe('Async JS body with tools.fs (promises), tools.JSZip, tools.DOMParser, tools.XMLSerializer, inputs and outputs (staged path arrays). Await every write.'),
    inputs: z.array(z.object({ path: filePath, sha256: sha256.optional() })).max(12).default([]).describe('Absolute source paths in order. Use sha256 from inspection for revision-checked copies.'),
    outputs: z.array(filePath).min(1).max(12).describe(`New absolute .${kind} paths. All staged files must pass structural and source revision checks before publication.`),
    asset_outputs: assetOutputs(12) }), 'author', false);
  if (kind !== 'pdf') register('convert_document', reference.convert + ' Requires installed LibreOffice. Refuses existing outputs, macros, embedded objects, external data and signatures in OOXML.' + publishing,
    z.object({ path: filePath, output: filePath, expected_sha256: sha256.optional(), asset_outputs: assetOutputs(1) }), 'convert', false);
  else register('render_pdf_page', 'Render one PDF page to a new PNG for visual inspection; attaches the image when small enough. Use successive page numbers as needed.',
    z.object({ path: filePath, output: filePath, expected_sha256: sha256.optional(), page: z.number().int().min(1).default(1), scale: z.number().min(0.25).max(3).default(1.5) }), 'render', false);
  if (kind === 'pptx') register('render_presentation', 'Render actual PPTX slides to a new PNG using the same Chromium renderer as CardBush desktop preview. Single page by default; pages makes a contact sheet in the supplied order. Does not edit the source. Requires the CardBush desktop host; no HTML approximation or embedded thumbnail fallback.',
    z.object({ path: filePath, output: filePath, expected_sha256: sha256.optional(),
      pages: z.array(z.number().int().min(1)).min(1).max(50).default([1]),
      width: z.number().int().min(320).max(3840).default(1440), columns: z.number().int().min(1).max(8).default(3) }), 'presentation-render', false);
  return server;
}
export function startDocumentServer(kind) { return serveStdio(() => createDocumentServer(kind)); }
