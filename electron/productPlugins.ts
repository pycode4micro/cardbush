import { leaseTemporaryDirectory } from './cacheMaintenance';
import { unprotectConfiguration } from '@cardbush/platform/credentials';
import { isCoreCapabilityId } from './coreCapabilities';
import { resolveRuntimePluginPackage, readRuntimePluginBundle } from './runtimePluginPackage';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { renamePluginDirectory, retryPluginDirectoryOperation } from './pluginFileOperations';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { resolvePluginManifest, pluginRootForManifest, type ResolvedPluginManifest } from './pluginManifest';
import { safePackagePath } from './pluginPackagePaths';
import { localLargeLogo } from './pluginPresentation';
import { pluginRuntimeFingerprint } from './pluginRuntimeFingerprint';
import { MissingPluginEnvironmentError, pluginDataDirectory } from './pluginEnvironment';

import type {
  CardbushPluginCatalogEntry,
  CardbushPluginComponent,
  CardbushAppPluginConfig,
} from '@cardbush/product-host' with { 'resolution-mode': 'import' };

export interface PluginRoot {
  path: string;
  source: 'bundled' | 'user';
}

export interface EnabledProductPluginSkillRoot {
  path: string;
  pluginId: string;
  pluginName: string;
  pluginSource: PluginRoot['source'];
}

export type ProductPluginReplacement = (pluginId: string,
  replace: () => Promise<{ id: string; manifestPath: string }>,
) => Promise<{ id: string; manifestPath: string }>;

export interface ProductPluginInstallOptions {
  trace?: import('./pluginInstallTrace').PluginInstallTrace;
  mirrors?: Partial<Record<'python' | 'node', string>>;
  expectedId: string;
  expectedVersion?: string;
  checkNewPackage: (pluginId: string) => Promise<boolean | void>;
  signal?: AbortSignal;
}

interface MarketplaceEntry {
  name: string;
  path: string;
  installation: 'AVAILABLE' | 'INSTALLED_BY_DEFAULT';
}

let pluginInstallQueue: Promise<void> = Promise.resolve();
const pluginLifecycles = new Map<string, Promise<void>>();

/** Reserve one destination across staging, replacement and uninstall. Unrelated
 * packages can prepare in parallel while the published catalog stays readable. */
export async function withProductPluginLifecycle<T>(root: string, id: string, operation: () => Promise<T>): Promise<T> {
  const target = resolve(root, id);
  const key = process.platform === 'win32' ? target.toLowerCase() : target;
  const result = (pluginLifecycles.get(key) ?? Promise.resolve()).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  pluginLifecycles.set(key, tail);
  try { return await result; }
  finally { if (pluginLifecycles.get(key) === tail) pluginLifecycles.delete(key); }
}

/** Only publication/rollback and file removal block catalog readers. Never
 * wait on runtime shutdown, copying or a package manager inside this queue. */
function publishPluginFiles<T>(operation: () => Promise<T>): Promise<T> {
  const result = pluginInstallQueue.then(operation);
  pluginInstallQueue = result.then(() => undefined, () => undefined);
  return result;
}

export async function loadProductPluginCatalog(
  roots: PluginRoot[],
  excludedIds?: ReadonlySet<string>,
): Promise<CardbushPluginCatalogEntry[]> {
  // A publication can start after the initial wait, even between the two
  // renames of a replacement. Do not expose a partial catalog to the runtime.
  for (;;) {
    const generation = pluginInstallQueue;
    await generation;
    if (generation !== pluginInstallQueue) continue;
    try {
      const plugins = await readPluginCatalog(roots, excludedIds);
      if (generation === pluginInstallQueue) return plugins;
    } catch (error) {
      if (generation === pluginInstallQueue) throw error;
    }
  }
}

async function readPluginCatalog(roots: PluginRoot[], excludedIds?: ReadonlySet<string>) {
  const plugins = new Map<string, CardbushPluginCatalogEntry>();
  for (const root of roots) {
    const rootPath = resolve(root.path);
    const entries = await marketplaceEntries(rootPath);
    for (const entry of entries) {
      // Team is now a native Runtime feature; do not activate its former package.
      if (entry.name === 'team' || excludedIds?.has(entry.name)) continue;
      const pluginRoot = resolve(rootPath, entry.path);
      if (!inside(rootPath, pluginRoot)) continue;
      const resolved = await resolvePluginManifest(pluginRoot).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (!resolved) continue;
      if (resolved.manifest.name === 'team') continue;
      if (root.source === 'user' && isCoreCapabilityId(String(resolved.manifest.name ?? ''))) continue;
      const plugin = await decodeManifest({
        resolved,
        source: root.source,
        installation: root.source === 'user' ? 'INSTALLED_BY_DEFAULT' : entry.installation,
      });
      if (entry.name && entry.name !== plugin.id) {
        throw new Error(`Marketplace entry ${entry.name} does not match plugin manifest ${plugin.id}.`);
      }
      plugins.set(plugin.id, plugin);
    }
  }
  return [...plugins.values()];
}

/**
 * Resolves Skill roots from installed and enabled plugins against the current
 * catalog. Paths stored in the user configuration are deliberately ignored so
 * a development checkout move or packaged-app upgrade cannot leave stale or
 * user-edited executable paths behind.
 */
export async function loadEnabledProductPluginSkillRoots(
  roots: PluginRoot[],
  configPath: string,
): Promise<string[]> {
  return (await loadEnabledProductPluginSkillRootEntries(roots, configPath))
    .map((entry) => entry.path);
}

export async function loadEnabledProductPluginSkillRootEntries(
  roots: PluginRoot[],
  configPath: string,
): Promise<EnabledProductPluginSkillRoot[]> {
  const catalog = await loadEnabledProductPlugins(roots, configPath);
  const result = new Map<string, EnabledProductPluginSkillRoot>();
  for (const plugin of catalog) {
    for (const root of plugin.skillRoots ?? []) {
      const resolvedRoot = resolve(root);
      result.set(resolvedRoot, {
        path: resolvedRoot,
        pluginId: plugin.id,
        pluginName: plugin.name,
        pluginSource: plugin.source,
      });
    }
  }
  return [...result.values()];
}

export async function loadEnabledProductPlugins(roots: PluginRoot[], configPath: string) {
  let snapshot: Record<string, unknown> | null = null;
  try {
    snapshot = unprotectConfiguration(await readJson(configPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (snapshot && snapshot.serviceEnabled === false) return [];
  const stored = new Map<string, Record<string, unknown>>();
  if (snapshot && Array.isArray(snapshot.plugins)) {
    for (const candidate of snapshot.plugins) {
      const state = objectOrEmpty(candidate);
      const id = string(state.id);
      if (id) stored.set(id, state);
    }
  }
  const catalog = await loadProductPluginCatalog(roots, new Set([...stored]
    .filter(([, state]) => state.removalPending === true).map(([id]) => id)));
  return catalog.filter((plugin) => {
    const state = stored.get(plugin.id);
    const installed = state
      ? state.installed === true
      : plugin.installation === 'INSTALLED_BY_DEFAULT';
    const enabled = installed && (state ? state.enabled === true : installed);
    return enabled;
  }).map(plugin => ({ ...plugin, config: objectOrEmpty(stored.get(plugin.id)?.config) }));
}

export async function loadEnabledProductPluginExtensions(roots: PluginRoot[], configPath: string) {
  const extensions = await Promise.all((await loadEnabledProductPlugins(roots, configPath)).map(async plugin => {
    const root = pluginRootForManifest(plugin.manifestPath);
    const value = (await resolvePluginManifest(root)).extensions;
    if (value.issues.length) throw new Error(`Plugin ${plugin.id} has unsupported runtime components: ${value.issues.map(issue => issue.detail).join('; ')}`);
    const trusted = new Set(Array.isArray(plugin.config.trustedHookHashes) ? plugin.config.trustedHookHashes.filter(item => typeof item === 'string') : []);
    return { ...value, agents: value.agents.map(agent => ({ ...agent, trusted: Boolean(agent.definitionHash && trusted.has(agent.definitionHash)) })), hooks: value.hooks.map(hook => ({ ...hook, trusted: Boolean(hook.definitionHash && trusted.has(hook.definitionHash)) })) };
  }));
  return { hooks: extensions.flatMap(value => value.hooks), agents: extensions.flatMap(value => value.agents), commands: extensions.flatMap(value => value.commands), skills: extensions.flatMap(value => value.skills) };
}

export async function loadEnabledProductRuntimeExtensions(roots: PluginRoot[], configPath: string) {
  return Promise.all((await loadEnabledProductPlugins(roots, configPath)).filter(plugin => plugin.runtimeExtensions?.length).map(async plugin => {
    const resolved = await resolvePluginManifest(pluginRootForManifest(plugin.manifestPath));
    const extension = await resolveRuntimePluginPackage(resolved.root, resolved.manifest);
    if (!extension) throw new Error(`Plugin ${plugin.id} lost its Runtime declaration. Refresh the catalog.`);
    return { ...extension, ...await readRuntimePluginBundle(extension.entry) };
  }));
}

export async function loadEnabledProductRuntimeRenderers(roots: PluginRoot[], configPath: string) {
  const result = [];
  for (const plugin of await loadEnabledProductPlugins(roots, configPath)) {
    if (!plugin.runtimeExtensions?.length) continue;
    try {
      const resolved = await resolvePluginManifest(pluginRootForManifest(plugin.manifestPath));
      const extension = await resolveRuntimePluginPackage(resolved.root, resolved.manifest);
      if (extension?.renderer) result.push({ id: plugin.id, name: plugin.name, ...await readRuntimePluginBundle(extension.renderer) });
    } catch (error) { result.push({ id: plugin.id, name: plugin.name, error: error instanceof Error ? error.message : String(error) }); }
  }
  return result;
}

export interface DeferredPluginServer {
  id: string;
  pluginId: string;
  description: string;
  load: () => Promise<Record<string, unknown>>;
  environmentError?: MissingPluginEnvironmentError;
}

/** External plugin MCP servers use their own namespace and explicit permission. */
export async function loadEnabledProductPluginMcpServers(roots: PluginRoot[], configPath: string, standalone: Array<Record<string, unknown>> = [], dataRoot = join(dirname(configPath), 'plugin-data'),
  activateOptional?: (server: DeferredPluginServer) => boolean) {
  const { resolvePluginMcpConnection, pluginMcpServerId } = await import('./pluginMcpConfiguration.mjs');
  const { pluginRuntimeCommand } = await import('@cardbush/platform');
  const { mcpAttachmentReadersSchema, mcpFileOperationsSchema } = await import('@cardbush/bush-protocol');
  const servers: Record<string, unknown>[] = [];
  for (const plugin of await loadEnabledProductPlugins(roots, configPath)) {
    if (plugin.id === 'computer-use' || plugin.id === 'chrome') continue;
    const root = pluginRootForManifest(plugin.manifestPath);
    const { manifest, registeredApps } = await resolvePluginManifest(root);
    const policies = objectOrEmpty(plugin.config.mcp_servers);
    const declarations = objectOrEmpty(manifest.mcpServers);
    let fingerprint: string | undefined;
    for (const name of new Set([...Object.keys(declarations), ...Object.keys(registeredApps)])) {
      const settings = objectOrEmpty(policies[name]);
      const resolveConnection = () => resolvePluginMcpConnection(plugin.id, name, root, declarations, registeredApps, settings, standalone, dataRoot);
      const prepare = async (configured: NonNullable<ReturnType<typeof resolveConnection>>) => {
        const transport = configured.transport;
        if (transport.kind === 'stdio' || ('headersHelper' in transport && transport.headersHelper)) await mkdir(pluginDataDirectory(plugin.id, dataRoot), { recursive: true });
        if (!('command' in transport) || !transport.command) return configured;
        fingerprint ??= await pluginRuntimeFingerprint(root, plugin.version);
        const declaration = objectOrEmpty(declarations[name]);
        const trusted = plugin.source === 'bundled' && !settings.server && !Object.keys(objectOrEmpty(settings.connection)).length;
        const readers = trusted ? mcpAttachmentReadersSchema.safeParse(declaration.cardbush_attachment_readers).data : undefined;
        const operations = trusted && declaration.cardbush_file_operations !== undefined
          ? mcpFileOperationsSchema.parse(declaration.cardbush_file_operations) : undefined;
        const invocation = pluginRuntimeCommand(transport.command, transport.args);
        // Include the selected interpreter in change detection; the launcher still resolves aliases at startup.
        const implementationFingerprint = invocation.command === transport.command ? fingerprint
          : createHash('sha256').update(JSON.stringify([fingerprint, invocation.command])).digest('hex');
        return { ...configured, implementationFingerprint,
          ...(readers ? { attachmentReaders: readers } : {}), ...(operations ? { fileOperations: operations } : {}) };
      };
      let configured;
      try { configured = resolveConnection(); }
      catch (error) {
        if (!(error instanceof MissingPluginEnvironmentError) || error.required) throw error;
        if (plugin.source === 'user' && activateOptional) {
          activateOptional({ id: pluginMcpServerId(plugin.id, name), pluginId: plugin.id, description: plugin.description || plugin.name, environmentError: error,
            load: async () => {
              const current = resolveConnection();
              if (!current) throw error;
              return prepare(current);
            } });
        }
        continue;
      }
      if (!configured) continue;
      const load = () => prepare(configured);
      if (plugin.source === 'user' && !configured.required && activateOptional &&
        !activateOptional({ id: configured.id, pluginId: plugin.id, description: plugin.description || plugin.name, load })) continue;
      servers.push(await load());
    }
  }
  if (new Set(servers.map(server => server.id)).size !== servers.length) throw new Error('Plugin MCP server IDs collide after namespacing.');
  return servers;
}

export async function installProductPlugin(
  sourcePath: string,
  userPluginRoot: string,
  replacePlugin?: ProductPluginReplacement,
  options?: ProductPluginInstallOptions,
  checkOrigin?: () => Promise<void>,
): Promise<{ id: string; manifestPath: string }> {
  options?.signal?.throwIfAborted();
  const source = resolve(sourcePath);
  const candidate = await resolvePluginManifest(source);
  const id = requiredString(candidate.manifest.name, 'plugin.name');
  if (options && id !== options.expectedId) throw new Error('Plugin manifest name changed during installation. Try again.');
  return withProductPluginLifecycle(userPluginRoot, id, async () => {
    options?.signal?.throwIfAborted();
    await checkOrigin?.();
    const installed = !!await ownedDirectory(userPluginRoot, id);
    const replacing = options ? !!await options.checkNewPackage(id) : installed;
    if (options && replacing && (!replacePlugin || !installed)) {
      throw new Error('The installed plugin is unavailable for replacement.');
    }
    if (!replacing && installed) {
      throw new Error('A directory already exists for this plugin. Inspect the existing package before installing.');
    }
    return installProductPluginTransaction(source, userPluginRoot, replacing, id, replacePlugin, options, checkOrigin);
  });
}

/** Removal uses the same file queue as installation; callers cannot supply a path. */
export async function removeProductPlugin<T>(plugin: CardbushAppPluginConfig, userPluginRoot: string,
  dataDirectories: Array<{ root: string; name: string }>, commit: () => Promise<T>): Promise<T> {
  return publishPluginFiles(async () => {
    if (plugin.source !== 'user' || safePackagePath(plugin.id) !== plugin.id || /[\\/]/.test(plugin.id)) {
      throw new Error('Only user-installed plugin packages can be removed.');
    }
    const target = resolve(userPluginRoot, plugin.id);
    if (resolve(pluginRootForManifest(plugin.manifestPath)) !== target) throw new Error('Plugin installation path changed. Refresh before uninstalling.');
    // Validate every deletion before touching any of them. A junction must never
    // turn an uninstall into deletion of a source checkout or another package.
    const directories = [...dataDirectories, { root: userPluginRoot, name: plugin.id }];
    for (const entry of directories) await ownedDirectory(entry.root, entry.name);
    for (const entry of directories) {
      await retryPluginDirectoryOperation(plugin.id, 'uninstall', resolve(entry.root, entry.name), async () => {
        const directory = await ownedDirectory(entry.root, entry.name);
        if (directory) await rm(directory, { recursive: true, force: true });
      });
    }
    return commit();
  });
}

async function ownedDirectory(root: string, name: string): Promise<string | undefined> {
  if (safePackagePath(name) !== name || /[\\/]/.test(name)) throw new Error('Invalid plugin data directory.');
  const parent = resolve(root), target = resolve(parent, name);
  if (dirname(target) !== parent) throw new Error('Plugin directory escapes its managed root.');
  const info = await lstat(target).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
  if (!info) return undefined;
  if (info.isSymbolicLink() || !info.isDirectory() || dirname(await realpath(target)) !== await realpath(parent)) {
    throw new Error('Plugin directory is not an owned installation directory.');
  }
  return target;
}

/** Validate an acquired package before it is offered for installation. */
export async function inspectProductPlugin(source: string): Promise<CardbushPluginCatalogEntry> {
  return decodeManifest({ resolved: await resolvePluginManifest(source),
    source: 'user', installation: 'INSTALLED_BY_DEFAULT' });
}

async function installProductPluginTransaction(source: string, userPluginRoot: string, replacing: boolean, expectedId: string,
  replacePlugin?: ProductPluginReplacement, options?: ProductPluginInstallOptions, checkOrigin?: () => Promise<void>) {
  options?.signal?.throwIfAborted();
  const resolved = await resolvePluginManifest(source);
  const { manifest } = resolved;
  const id = requiredString(manifest.name, 'plugin.name');
  if (id !== expectedId) throw new Error('Plugin manifest name changed during installation. Try again.');
  if (options?.expectedVersion !== undefined && manifest.version !== options.expectedVersion) throw new Error('The candidate package version changed. Check the version again.');
  await decodeManifest({
    resolved,
    source: 'user',
    installation: 'INSTALLED_BY_DEFAULT',
  });
  validateRuntimeExtensions(resolved);
  const targetRoot = resolve(userPluginRoot);
  const target = resolve(targetRoot, id);
  if (!inside(targetRoot, target)) throw new Error('Plugin destination escapes the user plugin root.');
  if (inside(source, targetRoot)) throw new Error('Plugin destination must not be inside its source directory.');
  await mkdir(targetRoot, { recursive: true });
  if (inside(await realpath(source), await realpath(targetRoot))) {
    throw new Error('Plugin destination must not be inside its source directory.');
  }
  // Staging is outside the catalog so incomplete copies are never discovered.
  const work = await mkdtemp(join(dirname(targetRoot), '.cardbush-plugin-install-'));
  const releaseCacheLease = await leaseTemporaryDirectory(work);
  const temporary = join(work, 'staged', id);
  const backup = join(work, 'previous');
  let preserveBackup = false;
  try {
    options?.trace?.enter('staging');
    const { dependencyCopyFilter, preparePluginDependencies } = await import('./pluginDependencies.mjs');
    await mkdir(dirname(temporary), { recursive: true });
    await cp(source, temporary, {
      recursive: true, errorOnExist: true, filter: await dependencyCopyFilter(source, objectOrEmpty(manifest.mcpServers)),
    });
    const staged = await resolvePluginManifest(temporary);
    await decodeManifest({ resolved: staged,
      source: 'user', installation: 'INSTALLED_BY_DEFAULT' });
    validateRuntimeExtensions(staged);
    if (staged.manifest.name !== id) throw new Error('Plugin manifest name changed during installation. Try again.');
    if (staged.manifest.version !== manifest.version) throw new Error('The candidate package version changed. Check the version again.');
    await preparePluginDependencies(temporary, objectOrEmpty(staged.manifest.mcpServers), { ...options, manifest: staged.manifest });
    options?.signal?.throwIfAborted();
    // Selection and dependency preparation can be far apart in time. Recheck
    // the installed version before suspending a live service.
    await checkOrigin?.();
    if (options && !!await options.checkNewPackage(id) !== replacing) throw new Error('The installed package changed. Inspect it again.');
    options?.signal?.throwIfAborted();
    const publish = () => publishPluginFiles(async () => {
      options?.trace?.enter('publication');
      const current = await resolvePluginManifest(source);
      if (current.manifest.name !== id) throw new Error('Plugin manifest name changed during installation. Try again.');
      if (current.manifest.version !== staged.manifest.version) throw new Error('The candidate package version changed. Check the version again.');
      if (!!await ownedDirectory(userPluginRoot, id) !== replacing) throw new Error('The installed package changed. Inspect it again.');
      // Once replacement starts, finish the transaction or restore the backup.
      options?.signal?.throwIfAborted();
      if (replacing) await renamePluginDirectory(id, 'retire', target, backup);
      try { await renamePluginDirectory(id, 'publish', temporary, target); }
      catch (error) {
        if (replacing) {
          try { await renamePluginDirectory(id, 'rollback', backup, target); }
          catch (restoreError) {
            preserveBackup = true;
            throw new AggregateError([error, restoreError], `Plugin update failed; previous plugin retained at ${backup}`);
          }
        }
        throw error;
      }
      options?.trace?.committed();
      return { id, manifestPath: join(target, relative(temporary, staged.manifestPath)) };
    });
    return await (replacing && replacePlugin ? replacePlugin(id, publish) : publish());
  } finally {
    releaseCacheLease();
    if (!preserveBackup) await rm(work, { recursive: true, force: true }).catch((error: unknown) => {
      // A running old plugin may still hold a Windows file handle. The committed
      // installation remains successful; retain cleanup diagnostics for this directory.
      console.warn('Plugin staging cleanup deferred:', work, error instanceof Error ? error.message : String(error));
    });
  }
}

function validateRuntimeExtensions({ manifest, extensions: { issues } }: ResolvedPluginManifest) {
  if (issues.length) throw new Error(`Plugin ${manifest.name} has unsupported runtime components: ${issues.map(issue => issue.detail).join('; ')}`);
}

async function marketplaceEntries(root: string): Promise<MarketplaceEntry[]> {
  const marketplace = await readJson(join(root, 'marketplace.json')).catch(() => null);
  if (marketplace && Array.isArray(marketplace.plugins)) {
    return marketplace.plugins.map((candidate) => {
      const item = object(candidate, 'Marketplace plugin entry must be an object.');
      const source = object(item.source, 'Marketplace source must be an object.');
      const policy = object(item.policy, 'Marketplace policy must be an object.');
      const installation = string(policy.installation);
      if (source.source !== 'local' || !['AVAILABLE', 'INSTALLED_BY_DEFAULT'].includes(installation)) {
        throw new Error('CardBush currently accepts local AVAILABLE or INSTALLED_BY_DEFAULT plugins.');
      }
      return {
        name: requiredString(item.name, 'plugin.name'),
        path: requiredString(source.path, 'plugin.source.path'),
        installation: installation as MarketplaceEntry['installation'],
      };
    });
  }
  const directories = await readdir(root, { withFileTypes: true }).catch(() => []);
  return directories
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      path: `./${entry.name}`,
      installation: 'INSTALLED_BY_DEFAULT' as const,
    }));
}

async function decodeManifest(input: {
  resolved: ResolvedPluginManifest;
  source: 'bundled' | 'user';
  installation: 'AVAILABLE' | 'INSTALLED_BY_DEFAULT';
}): Promise<CardbushPluginCatalogEntry> {
  const { source, installation, resolved } = input;
  const { manifest, manifestPath, root: pluginRoot, skillRoots } = resolved;
  const id = requiredString(manifest.name, 'plugin.name');
  if (source === 'user' && isCoreCapabilityId(id)) throw new Error(`${id} is a CardBush core capability and cannot be replaced by a plugin.`);
  if (!/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(id)) {
    throw new Error(`Invalid CardBush plugin name: ${id}`);
  }
  safePackagePath(id);
  const interfaceMetadata = objectOrEmpty(manifest.interface);
  const author = objectOrEmpty(manifest.author);
  const logoPath = await assetPath(pluginRoot, interfaceMetadata.logo, true);
  const logoDarkPath = await assetPath(pluginRoot, interfaceMetadata.logoDark, true);
  return {
    id,
    name: string(interfaceMetadata.displayName) || displayName(id),
    description: string(interfaceMetadata.shortDescription ?? manifest.description) || id,
    longDescription: string(interfaceMetadata.longDescription ?? manifest.description) || id,
    version: requiredString(manifest.version, 'plugin.version'),
    developerName: string(interfaceMetadata.developerName ?? author.name) || 'Unknown',
    category: string(interfaceMetadata.category) || 'Other',
    capabilities: stringArray(interfaceMetadata.capabilities).slice(0, 12),
    keywords: stringArray(manifest.keywords).slice(0, 24),
    defaultPrompts: stringArray(interfaceMetadata.defaultPrompt).slice(0, 3),
    localizations: pluginLocalizations(objectOrEmpty(manifest.cardbush).localizations
      ?? objectOrEmpty(objectOrEmpty(manifest.extensions)['com.cardbush']).localizations),
    brandColor: string(interfaceMetadata.brandColor) || '#5f8f79',
    logoPath,
    logoDarkPath,
    logoLargePath: await localLargeLogo(pluginRoot, interfaceMetadata.logoLarge),
    manifestPath,
    source,
    installation,
    authentication: resolved.authentication,
    skillRoots,
    runtimeExtensions: (await resolveRuntimePluginPackage(pluginRoot, manifest)) ? [id] : [],
    components: await componentsFromManifest(resolved),
  };
}

function pluginLocalizations(value: unknown): CardbushPluginCatalogEntry['localizations'] {
  const input = objectOrEmpty(value);
  const result: NonNullable<CardbushPluginCatalogEntry['localizations']> = {};
  for (const language of ['zh', 'en'] as const) {
    const fields = objectOrEmpty(input[language]);
    const description = string(fields.shortDescription);
    const longDescription = string(fields.longDescription);
    const defaultPrompts = stringArray(fields.defaultPrompt).slice(0, 3);
    if (description || longDescription || defaultPrompts.length) result[language] = {
      ...(description ? { description } : {}),
      ...(longDescription ? { longDescription } : {}),
      ...(defaultPrompts.length ? { defaultPrompts } : {}),
    };
  }
  return Object.keys(result).length ? result : undefined;
}

async function componentsFromManifest(
  { manifest, root, skillRoots, extensions, registeredApps }: ResolvedPluginManifest,
): Promise<CardbushPluginComponent[]> {
  const result: CardbushPluginComponent[] = [];
  const runtime = await resolveRuntimePluginPackage(root, manifest);
  if (runtime) result.push({ kind: 'runtime', id: runtime.id, name: runtime.id, description: 'Installed CardBush native extension', runtime: { settings: Boolean(runtime.renderer) } });
  // Registered MCP connections are not launchable pages. Applications opt in
  // separately, with an actual web URL or this package's validated renderer.
  const applications = objectOrEmpty(manifest.cardbush).applications;
  if (applications !== undefined) {
    if (!Array.isArray(applications) || applications.length > 16) throw new Error('cardbush.applications must contain at most 16 pages.');
    const ids = new Set<string>();
    for (const value of applications) {
      const page = objectOrEmpty(value), id = requiredString(page.id, 'application.id');
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || ids.has(id)) throw new Error('Application page IDs must be unique within a plugin.');
      ids.add(id);
      let app: NonNullable<CardbushPluginComponent['app']>;
      if (page.renderer === true && page.url === undefined && runtime?.renderer) app = { kind: 'renderer', extensionId: runtime.id };
      else if (page.renderer === undefined && typeof page.url === 'string' && page.url.length <= 4096) {
        const url = new URL(page.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Application pages require an HTTP / HTTPS URL without credentials.');
        app = { kind: 'url', url: url.href };
      } else throw new Error('Application pages require a web URL or a packaged Runtime renderer.');
      result.push({ kind: 'app', id: `page:${id}`, name: requiredString(page.title, 'application.title'), description: string(page.description), app });
    }
  }
  for (const command of extensions.commands) result.push({ kind: 'command', id: command.id, name: `/${command.id}`, description: command.description });
  for (const agent of extensions.agents) result.push({ kind: 'agent', id: agent.id, name: agent.name, description: agent.description,
    ...(agent.mcpServers?.some(server => typeof server !== 'string') ? { hook: { definitionHash: agent.definitionHash!, definition: { agent: agent.id, mcpServers: agent.mcpServers }, executable: true } } : {}) });
  for (const hook of extensions.hooks) result.push({ kind: 'hook', id: hook.id, name: hook.event,
    description: hook.type === 'mcp_tool' ? `${hook.server}/${hook.tool}` : hook.type === 'http' ? hook.url! : hook.type === 'prompt' || hook.type === 'agent' ? `${hook.type}: ${hook.dialect === 'claude' ? hook.prompt : 'parsed but skipped'}` : hook.command,
    hook: { definitionHash: hook.definitionHash!, definition: hook.definition!, executable: hook.dialect === 'claude' || (hook.type !== 'prompt' && hook.type !== 'agent') } });
  for (const root of skillRoots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const directories = entries.some(item => item.isFile() && item.name === 'SKILL.md') ? [root]
      : entries.filter(item => item.isDirectory()).map(item => join(root, item.name));
    for (const directory of directories) {
      const skillPath = join(directory, 'SKILL.md');
      const content = await readFile(skillPath, 'utf8').catch(() => '');
      if (!content) continue;
      const metadata = frontmatter(content);
      const id = string(metadata.name) || basename(directory);
      result.push({
        kind: 'skill',
        id,
        name: displayName(id),
        description: string(metadata.description) || 'Plugin Skill',
      });
    }
  }
  const mcpServers = objectOrEmpty(manifest.mcpServers);
  for (const id of new Set([...Object.keys(mcpServers), ...Object.keys(registeredApps)])) {
    const bundled = Object.hasOwn(mcpServers, id), app = registeredApps[id];
    const server = objectOrEmpty(mcpServers[id]);
    result.push({ kind: bundled ? 'mcp' : 'app', id, name: displayName(id), description: bundled ? 'MCP service' : 'Registered MCP connection', mcp: {
      ...(bundled ? { transport: string(server.type) || (server.url ? 'http' : 'stdio'), ...(server.url ? { url: string(server.url) } : {}) } : {}),
      ...(app ? { registeredAppId: app.id, required: app.required } : {}),
    } });
  }
  return result;
}

function frontmatter(content: string): Record<string, unknown> {
  if (!content.startsWith('---')) return {};
  const end = content.indexOf('\n---', 3);
  if (end < 0) return {};
  const result: Record<string, unknown> = {};
  for (const line of content.slice(3, end).split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!match) continue;
    const value = match[2].trim();
    result[match[1]] = ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
      ? value.slice(1, -1)
      : value;
  }
  return result;
}

async function assetPath(root: string, value: unknown, optional = false): Promise<string> {
  const candidate = string(value);
  if (!candidate) {
    if (optional) return '';
    throw new Error('plugin.interface.logo is required.');
  }
  const path = safePluginPath(root, candidate);
  if (!(await stat(path).catch(() => null))?.isFile()) throw new Error(`Plugin asset is missing: ${candidate}`);
  return path;
}

function safePluginPath(root: string, value: string): string {
  if (isAbsolute(value)) throw new Error('Plugin component paths must be relative.');
  const path = resolve(root, value);
  if (!inside(root, path)) throw new Error(`Plugin path escapes its root: ${value}`);
  return path;
}

function inside(root: string, path: string): boolean {
  const value = relative(resolve(root), resolve(path));
  return value === '' || (!value.startsWith('..') && !isAbsolute(value));
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return object(JSON.parse(await readFile(path, 'utf8')), `Invalid JSON object: ${path}`);
}

function object(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function objectOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function string(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function requiredString(value: unknown, field: string): string {
  const result = string(value);
  if (!result) throw new Error(`${field} is required.`);
  return result;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(string).filter(Boolean) : [];
}

function displayName(value: string): string {
  return value.split(/[-_.]+/).filter(Boolean).map((part) => `${part[0]?.toUpperCase() ?? ''}${part.slice(1)}`).join(' ');
}
