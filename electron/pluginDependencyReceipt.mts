import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { pluginRuntimeExecutable, runtimeVersionPattern } from '@cardbush/platform';

export const pluginDependencyDirectory = '.cardbush-dependencies';
export const receiptName = 'runtime.json';
const label = z.string().max(64).regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/);
const extras = z.array(label).max(16);
const external = z.array(z.strictObject({ name: label, capability: label.optional(), required: z.boolean() })).max(16);
const declaration = z.strictObject({
  python: z.strictObject({ extras }).optional(),
  external: external.optional(),
});

export function dependencyDeclaration(manifest?: Record<string, unknown>) {
  const extensions = manifest?.extensions as Record<string, { dependencies?: unknown }> | undefined;
  const raw = extensions?.['com.cardbush']?.dependencies;
  const parsed = declaration.safeParse(raw === undefined ? {} : raw);
  if (!parsed.success) throw Error('Invalid extensions.com.cardbush.dependencies. Use named Python extras or external requirements only.');
  return parsed.data;
}

const packageVersion = z.strictObject({
  name: z.string().max(128).regex(/^(?:@[\w.-]+\/)?[\w.-]+$/),
  version: z.string().max(64).regex(/^[\w.+!-]+$/),
});
const preparation = z.strictObject({
  installed_count: z.number().int().nonnegative(),
  extras: extras.optional(),
  direct_packages: z.array(packageVersion).max(12).optional(),
  packages_truncated: z.literal(true).optional(),
});
export type Preparation = z.infer<typeof preparation>;

// Only project the names and resolved versions. Installer reports may include private source URLs.
export function packageSummary(count: number, direct: unknown[]): Preparation {
  const packages = direct.slice(0, 12).flatMap(entry => {
    const item = packageVersion.safeParse(entry);
    return item.success ? [item.data] : [];
  });
  return { installed_count: count, direct_packages: packages,
    ...(direct.length > packages.length ? { packages_truncated: true } : {}) };
}
const version = z.string().regex(runtimeVersionPattern);
const saved = z.object({
  python: version.optional(), node: version.optional(),
  prepared: z.strictObject({ python: preparation.optional(), node: preparation.optional() }).optional(),
  external: external.optional(),
}).refine(record => !record.prepared || (Boolean(record.python) === Boolean(record.prepared.python)
  && Boolean(record.node) === Boolean(record.prepared.node)));

export function parseDependencyReceipt(raw: string) {
  const parsed = saved.safeParse(JSON.parse(raw));
  if (!parsed.success) throw Error('Invalid plugin dependency receipt. Reinstall this package.');
  return parsed.data;
}

export function privatePythonExecutable(root: string) {
  return join(root, pluginDependencyDirectory, 'python', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
}

// Derive locations from the committed package, never from a staging path or a manifest-provided executable.
export async function installationFacts(root: string, runtimeRoot?: string) {
  const directory = join(root, pluginDependencyDirectory);
  const path = join(directory, receiptName);
  const base = { path: root, mode: 'copied' };
  try {
    const info = await lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!info) return base;
    const file = info.isDirectory() && await lstat(path);
    if (!file || !file.isFile() || file.size > 16384) throw Error('Invalid dependency receipt');
    const record = parseDependencyReceipt(await readFile(path, 'utf8'));
    const runtimes = (['python', 'node'] as const).flatMap(kind => {
      const version = record[kind];
      if (!version) return [];
      const prepared = record.prepared?.[kind];
      const managed = pluginRuntimeExecutable(kind, version, runtimeRoot);
      return [{ kind, version, managed_executable: managed,
        executable: kind === 'python' && prepared ? privatePythonExecutable(root) : managed,
        dependency_dir: kind === 'python' ? join(directory, 'python') : join(root, 'node_modules'),
        ...(prepared ? { ...prepared, isolated: true } : {}),
      }];
    });
    return { ...base, ...(runtimes.length ? { mode: 'managed_source', runtimes } : {}),
      ...(record.external?.length ? { external: record.external.map(item => ({ ...item, status: 'unverified' })) } : {}) };
  } catch {
    return { ...base, dependency_receipt: 'unverified' };
  }
}
