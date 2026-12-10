import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ZodError } from 'zod';
import { AGENT_THREAD_SERVICE_COMMAND, AGENT_THREAD_SERVICE_PATH, agentThreadOperationSchema } from '@cardbush/bush-protocol';

type RuntimeCommand = (kind: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>;
const maxBodyBytes = 128 * 1024;
const unauthorized = () => Object.assign(Error('thread_service_unauthorized'), { status: 401 });

export async function agentThreadSocket(root: string) {
  const profile = await realpath(root);
  const hash = createHash('sha256').update(process.platform === 'win32' ? profile.toLowerCase() : profile).digest('hex').slice(0, 32);
  if (process.platform === 'win32') return `\\\\.\\pipe\\cardbush-threads-${hash}`;
  return join(tmpdir(), `cardbush-threads-${process.getuid?.()}-${hash}`, 'runtime.sock');
}

/** The token grants only thread-scoped operations, never access to the Agent API. */
export async function handleAgentThreadRequest(req: IncomingMessage, res: ServerResponse, command: RuntimeCommand) {
  const send = (status: number, value: unknown) => {
    if (!res.destroyed) res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(value));
  };
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  try {
    if (req.url !== AGENT_THREAD_SERVICE_PATH || req.method !== 'POST') { send(404, { error: { code: 'thread_endpoint_not_found' } }); return; }
    const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token || req.headers.origin !== undefined) throw unauthorized();
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') { send(415, { error: { code: 'content_type_required' } }); return; }
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > maxBodyBytes) { send(413, { error: { code: 'thread_request_too_large' } }); return; }
      chunks.push(Buffer.from(chunk));
    }
    const request = agentThreadOperationSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const result = await command(AGENT_THREAD_SERVICE_COMMAND, { authorization: token, request }, abort.signal);
    send(200, { result });
  } catch (error) {
    const code = (error as { code?: string; message?: string })?.code ?? (error as { message?: string })?.message;
    if ((error as { status?: number })?.status === 401 || code === 'thread_service_unauthorized') send(401, { error: { code: 'thread_service_unauthorized' } });
    else if (error instanceof ZodError || error instanceof SyntaxError || code === 'invalid_cursor') send(400, { error: { code: code === 'invalid_cursor' ? code : 'invalid_thread_request' } });
    else if (code && /^(thread_[a-z_]+|outcome_unknown)$/.test(code)) send(409, { error: { code } });
    else send(503, { error: { code: 'thread_runtime_unavailable' } });
  } finally { req.resume(); }
}

export async function openAgentThreadSocket(root: string, command: RuntimeCommand) {
  const path = await agentThreadSocket(root);
  const unix = process.platform !== 'win32';
  if (unix) {
    const directory = dirname(path);
    await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw Error('Thread socket directory is not private.');
  }
  const server = createServer((req, res) => { void handleAgentThreadRequest(req, res, command); });
  server.maxConnections = 64;
  server.requestTimeout = 35_000;
  const listen = () => new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => { server.off('error', reject); resolve(); });
  });
  try { await listen(); }
  catch (error) {
    if (!unix || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || !(await lstat(path)).isSocket()) throw error;
    const stale = await new Promise<boolean>(resolve => {
      const probe = createConnection(path);
      probe.once('connect', () => { probe.destroy(); resolve(false); });
      probe.once('error', (failure: NodeJS.ErrnoException) => resolve(failure.code === 'ECONNREFUSED'));
      probe.setTimeout(1000, () => { probe.destroy(); resolve(false); });
    });
    if (!stale) throw error;
    await unlink(path); await listen();
  }
  return async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections(); await closed;
  };
}
