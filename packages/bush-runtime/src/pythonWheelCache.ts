import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const pythonPackageIndex = 'https://pypi.org';
const fileOrigin = 'https://files.pythonhosted.org';
const maxWheelBytes = 128 * 1024 * 1024;
const maxReleaseBytes = 2 * 1024 * 1024;
export const pythonDigestPattern = /^[a-f0-9]{64}$/;
export const pythonWheelCacheFilename = /^(?:[a-f0-9]{64}(?:-[a-f0-9]{64}\.whl|\.json)|[a-f0-9-]{36}\.(?:part|json))$/;
export const pythonPackageName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-');

export interface LockedPythonPackage {
  name: string;
  version: string;
  sha256?: string;
  imports: string[];
}

interface Wheel {
  filename: string;
  url: string;
  sha256: string;
  bytes: number;
}

export class PythonDependencyError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function wheelEntry(value: Partial<Wheel>, requested: LockedPythonPackage, tags: Map<string, number>) {
  if (!value || typeof value !== 'object') return;
  const { filename, url, sha256, bytes } = value;
  if (typeof filename !== 'string' || !/^[A-Za-z0-9_.!+\-]{1,240}\.whl$/.test(filename) ||
      typeof url !== 'string' || typeof sha256 !== 'string' || !pythonDigestPattern.test(sha256) ||
      !Number.isSafeInteger(bytes) || bytes! <= 0 || bytes! > maxWheelBytes ||
      requested.sha256 && requested.sha256 !== sha256) return;
  const location = URL.parse(url);
  if (!location || location.origin !== fileOrigin || location.username || location.password || location.search || location.hash) return;
  try { if (decodeURIComponent(location.pathname.split('/').at(-1)!) !== filename) return; }
  catch { return; }
  const parts = filename.slice(0, -4).split('-');
  if (![5, 6].includes(parts.length) || pythonPackageName(parts[0]) !== requested.name ||
      parts[1].toLowerCase() !== requested.version.toLowerCase()) return;
  const [python, abi, platform] = parts.slice(-3).map(tag => tag.split('.'));
  let priority = Infinity;
  for (const [tag, order] of tags) {
    const [p, a, os] = tag.split('-');
    if (python.includes(p) && abi.includes(a) && platform.includes(os)) { priority = order; break; }
  }
  if (!Number.isFinite(priority)) return;
  return { wheel: { filename, url, sha256, bytes: bytes! }, priority };
}

async function requestFile(fetchArtifact: typeof fetch, url: string, signal: AbortSignal) {
  try {
    const response = await fetchArtifact(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]) });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 404) throw new PythonDependencyError('python_dependency_release_unavailable', 'The pinned release or wheel is unavailable on PyPI.');
      throw new PythonDependencyError('python_dependency_download_failed', `PyPI request returned HTTP ${response.status}.`);
    }
    return response.body;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PythonDependencyError) throw error;
    throw new PythonDependencyError('python_dependency_source_unreachable', 'Could not reach PyPI through the configured host network route.');
  }
}

async function discoverWheel(fetchArtifact: typeof fetch, input: LockedPythonPackage, tags: Map<string, number>, signal: AbortSignal) {
  const body = await requestFile(fetchArtifact, `${pythonPackageIndex}/pypi/${input.name}/${encodeURIComponent(input.version)}/json`, signal);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxReleaseBytes) throw new PythonDependencyError('python_dependency_metadata_invalid', 'The PyPI release metadata exceeds the size limit.');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  type Release = { urls?: Array<Partial<Pick<Wheel, 'filename' | 'url'>> & { size?: number; yanked?: boolean; digests?: { sha256?: string } }> };
  let release: Release | null;
  try { release = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Release | null; }
  catch { throw new PythonDependencyError('python_dependency_metadata_invalid', 'PyPI returned invalid release metadata.'); }
  const urls = release?.urls;
  const matches = (Array.isArray(urls) ? urls : []).flatMap(file => {
    if (!file || file.yanked) return [];
    const entry = wheelEntry({ filename: file.filename, url: file.url, bytes: file.size, sha256: file.digests?.sha256 }, input, tags);
    return entry ? [entry] : [];
  });
  const result = matches.sort((a, b) => a.priority - b.priority)[0]?.wheel;
  if (!result) throw new PythonDependencyError('python_dependency_wheel_incompatible',
    `No compatible wheel matched the pinned version and checksum for ${input.name}==${input.version}.`);
  return result;
}

async function matchesIntegrity(path: string, wheel: Wheel, signal: AbortSignal) {
  const file = await lstat(path);
  if (!file.isFile() || file.size !== wheel.bytes) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex') === wheel.sha256;
}

export async function getPythonWheel(cache: string, fetchArtifact: typeof fetch, input: LockedPythonPackage,
  tags: Map<string, number>, signal: AbortSignal) {
  const key = createHash('sha256').update(JSON.stringify([input.name, input.version, input.sha256 ?? '', [...tags.keys()]])).digest('hex');
  const ledger = join(cache, key + '.json');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  try {
    const candidate = wheelEntry(JSON.parse(await readFile(ledger, 'utf8')), input, tags)?.wheel;
    if (candidate) {
      const cachedPath = join(cache, `${key}-${candidate.sha256}.whl`);
      if (await matchesIntegrity(cachedPath, candidate, signal)) return { ...candidate, path: cachedPath, cached: true };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const wheel = await discoverWheel(fetchArtifact, input, tags, signal);
  const path = join(cache, `${key}-${wheel.sha256}.whl`);
  const id = randomUUID();
  const download = join(cache, id + '.part');
  const index = join(cache, id + '.json');
  try {
    const body = await requestFile(fetchArtifact, wheel.url, signal);
    const hash = createHash('sha256');
    let received = 0;
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > wheel.bytes) return done(new PythonDependencyError('python_dependency_integrity_failed', 'The wheel exceeded its published size.'));
        hash.update(chunk);
        done(null, chunk);
      },
      flush(done) {
        done(received === wheel.bytes && hash.digest('hex') === wheel.sha256 ? undefined :
          new PythonDependencyError('python_dependency_integrity_failed', 'The wheel did not match its published size and SHA-256.'));
      },
    });
    try { await pipeline(body, verify, createWriteStream(download, { flags: 'wx', mode: 0o600 }), { signal }); }
    catch (error) {
      signal.throwIfAborted();
      if (error instanceof PythonDependencyError) throw error;
      throw new PythonDependencyError('python_dependency_download_failed', 'The verified wheel download did not complete.');
    }
    signal.throwIfAborted();
    await rename(download, path);
    await writeFile(index, JSON.stringify(wheel), { flag: 'wx', mode: 0o600, signal });
    signal.throwIfAborted();
    await rename(index, ledger);
    return { ...wheel, path, cached: false };
  } finally { await Promise.all([rm(download, { force: true }), rm(index, { force: true })]); }
}
