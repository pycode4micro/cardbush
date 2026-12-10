import { request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { AGENT_THREAD_SERVICE_PATH } from '@cardbush/bush-protocol';
import { agentThreadSocket } from './agentThreadTransport.mjs';
import { localDesktopProfile } from './localProfilePaths.mjs';

const lineSchema = z.object({ id: z.string().min(1).max(160), authorization: z.string(), request: z.record(z.string(), z.unknown()) }).strict();
function invoke(socketPath: string, payload: z.infer<typeof lineSchema>) {
  return new Promise<unknown>((resolve, reject) => {
    if (!/^[a-f0-9]{64}$/.test(payload.authorization)) { resolve({ error: { code: 'thread_service_unauthorized' } }); return; }
    const body = JSON.stringify(payload.request);
    const call = httpRequest({ socketPath, path: AGENT_THREAD_SERVICE_PATH, method: 'POST', timeout: 35_000,
      headers: { Authorization: `Bearer ${payload.authorization}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) response.destroy(Error('thread_reply_too_large'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
      });
    });
    call.on('error', reject);
    call.on('timeout', () => call.destroy(Error('thread_runtime_unavailable')));
    call.end(body);
  });
}

export async function main(argv = process.argv.slice(3)) {
  const { values } = parseArgs({ args: argv, options: { stdio: { type: 'boolean' }, root: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) { process.stdout.write('Usage: cardbush threads --stdio [--root PROFILE]\n'); return 0; }
  if (!values.stdio) throw Error('Usage: cardbush threads --stdio [--root PROFILE]');
  const socket = await agentThreadSocket(values.root ?? localDesktopProfile());
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const active = new Set<Promise<void>>();
  for await (const line of input) {
    if (active.size >= 32) await Promise.race(active);
    const work = (async () => {
      let id: string | undefined;
      let envelope: unknown;
      try {
        if (Buffer.byteLength(line) > 128 * 1024) throw Error('thread_request_too_large');
        const parsed = JSON.parse(line);
        if (typeof parsed?.id === 'string' && parsed.id.length <= 160) id = parsed.id;
        const value = lineSchema.parse(parsed);
        try { envelope = await invoke(socket, value); }
        catch { envelope = { error: { code: 'thread_runtime_unavailable' } }; }
      } catch { envelope = { error: { code: 'invalid_thread_request' } }; }
      if (!process.stdout.write(JSON.stringify({ id: id ?? null, ...envelope as object }) + '\n')) await once(process.stdout, 'drain');
    })();
    active.add(work); void work.finally(() => active.delete(work)).catch(() => {});
  }
  await Promise.allSettled(active);
  return 0;
}
