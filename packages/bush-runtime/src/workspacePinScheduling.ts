import { realpath } from 'node:fs/promises';
import { isWithin } from './workspaceAccessPolicy.js';

interface PinTarget { path: string; directory: boolean }
interface Reservation<T> { value: T; done: Promise<void> }
const pinScopes = new Set<Reservation<readonly PinTarget[]>>();
const publications = new Set<Reservation<string>>();

function pinsDirectory(targets: readonly PinTarget[], directory: string) {
  // Each pin covers its ancestors. A directory tool can also pin descendants
  // as it opens files beneath its authorized root.
  return targets.some(target => isWithin(directory, target.path) ||
    target.directory && isWithin(target.path, directory));
}

function reserve<T>(queue: Set<Reservation<T>>, value: T, blockers: Promise<void>[], signal?: AbortSignal) {
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const entry = { value, done };
  queue.add(entry);
  const ready = Promise.all(blockers).then(() => signal?.throwIfAborted());
  let onAbort: (() => void) | undefined;
  return {
    ready: signal && blockers.length ? new Promise<void>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      ready.then(resolve, reject);
    }) : ready,
    release() {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      queue.delete(entry);
      finish();
    },
  };
}

// Register the entire admitted scope before waiting. An earlier publication
// cannot starve, and two multi-target tools never hold a partial reservation.
export function reserveWorkspacePins(targets: readonly PinTarget[], signal?: AbortSignal) {
  if (process.platform !== 'win32') return undefined;
  const blockers = [...publications].filter(entry => pinsDirectory(targets, entry.value));
  return reserve(pinScopes, targets, blockers.map(entry => entry.done), signal);
}

export async function publishWorkspaceObservation(directory: string, publish: () => Promise<void>) {
  if (process.platform !== 'win32') return publish();
  // The staging file already exists. Match canonical tool paths even when
  // the configured state directory was reached through a different spelling.
  const parent = await realpath(directory);
  const blockers = [...pinScopes].filter(entry => pinsDirectory(entry.value, parent));
  const publication = reserve(publications, parent, blockers.map(entry => entry.done));
  try {
    await publication.ready;
    await publish();
  } finally { publication.release(); }
}
