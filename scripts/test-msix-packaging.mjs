import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { getConfig } from 'app-builder-lib/out/util/config/config.js';
import { createManifest, msixRendererConfiguration, msixVersionConfiguration, validateIdentity } from './package-msix.mjs';
import { verifySdkArchive } from './msix-sdk.mjs';
import { browserConnectorLaunchPath } from '../dist-electron/browserConnectorRegistration.js';
import { minimumWindowsVersion } from '@cardbush/platform';

test('rejects an unverified Windows SDK download before running tools', () => {
  assert.throws(() => verifySdkArchive(Buffer.from('incomplete or modified SDK archive')), /SHA-256 mismatch/);
});

const identity = {
  identityName: '12345.ExampleApp', publisher: 'CN=00000000-0000-0000-0000-000000000001',
  publisherDisplayName: 'Example', displayName: 'CardBush', version: '1.0.0.0',
};

test('fails before building when Store identity or placeholders are incomplete', () => {
  for (const key of Object.keys(identity)) {
    assert.throws(() => validateIdentity({ ...identity, [key]: '' }));
    assert.throws(() => validateIdentity({ ...identity, [key]: 'REPLACE_WITH_VALUE' }));
  }
  assert.throws(() => validateIdentity({ ...identity, publisher: 'publisher name without CN' }));
  assert.throws(() => validateIdentity({ ...identity, identityName: '../wrong/path' }));
  assert.throws(() => validateIdentity({ ...identity, displayName: '${publisher}' }));
});

test('requires a Store-compatible four-part version and prevents silent beta collisions', () => {
  for (const version of ['1.0.0-beta.3', '1.0.0', '1.0.0.1', '0.1.0.0', '65536.0.0.0', '1.01.0.0']) {
    assert.throws(() => validateIdentity({ ...identity, version }));
  }
  assert.equal(validateIdentity({ ...identity, version: '1.0.3.0' }).version, '1.0.3.0');
});

test('Store identity drives both the displayed version and packaged Electron metadata', () => {
  for (const version of ['1.0.5.0', '2.13.4096.0']) {
    const configuration = msixVersionConfiguration({ ...identity, version });
    assert.equal(configuration.buildEnvironment.VITE_CARDBUSH_APP_VERSION, version);
    assert.equal(configuration.builder.buildVersion, version);
    assert.equal(configuration.builder.extraMetadata.version + '.0', version);
  }
  assert.throws(() => msixVersionConfiguration({ ...identity, version: '1.0.0-beta.4' }));
});

test('MSIX replaces retained local renderer chunks with an isolated build after builder config merge', async () => {
  const rendererDirectory = path.resolve('release-msix/fixture/renderer');
  const config = await getConfig(process.cwd(), null, msixRendererConfiguration(rendererDirectory));
  await config.beforePack({ packager: { config } });
  const root = config.files.find(entry => !entry.from).filter;
  assert.ok(root.includes('dist/**/*'));
  assert.ok(root.indexOf('!dist{,/**/*}') > root.indexOf('dist/**/*'));
  assert.equal(config.files.find(entry => entry.to === 'dist').from, rendererDirectory);
  assert.ok(root.includes('!assets/skills/**/*'));
  const homeComponentModules = 'assets/skills/cardbush-docs/scripts';
  assert.deepEqual(config.files.find(entry => entry.to === homeComponentModules), {
    from: homeComponentModules, to: homeComponentModules,
    filter: ['component-limits.mjs', 'component-origins.mjs'],
  });
});

test('Store names cannot inject XML or builder macros; numeric identity prefix is retained', () => {
  const manifest = createManifest({ ...identity, publisherDisplayName: 'A&B <"Studio">', displayName: "CardBush's tools" });
  assert.ok(manifest.includes('Name="12345.ExampleApp"'));
  assert.ok(manifest.includes('<PublisherDisplayName>A&amp;B &lt;&quot;Studio&quot;&gt;</PublisherDisplayName>'));
  assert.ok(manifest.includes('DisplayName="CardBush&apos;s tools"'));
  assert.ok(manifest.includes('Application Id="CardBush" Executable="app\\CardBush.exe"'));
});

test('browser connection needs no registry virtualization exemption or extra restricted capability', () => {
  const manifest = createManifest(identity);
  assert.doesNotMatch(manifest, /RegistryWriteVirtualization|ExcludedKey|unvirtualizedResources|NativeMessaging/);
  assert.doesNotMatch(manifest, /FileSystemWriteVirtualization|ExcludedDirector/);
  assert.equal(/MinVersion="([^"]+)"/.exec(manifest)?.[1], minimumWindowsVersion);
});

test('MSIX no longer exposes a Native Messaging execution alias; legacy paths remain identifiable', () => {
  const manifest = createManifest(identity);
  assert.doesNotMatch(manifest, /appExecutionAlias|AppExecutionAlias/);
  assert.match(manifest, /<Application [^>]*desktop4:SupportsMultipleInstances="true"/);
  assert.doesNotMatch(manifest, /ExecutionAlias/);
  const executable = 'C:\\Program Files\\WindowsApps\\test\\app\\resources\\chrome-native-host\\CardBushBrowserHost.exe';
  assert.equal(browserConnectorLaunchPath(executable, false), executable, 'non-MSIX installs retain direct execution');
  assert.equal(browserConnectorLaunchPath(executable, true, 'C:\\Users\\Test\\AppData\\Local'),
    path.join('C:\\Users\\Test\\AppData\\Local', 'Microsoft', 'WindowsApps', 'CardBushBrowserHost.exe'));
  assert.throws(() => browserConnectorLaunchPath(executable, true, ''), /LOCALAPPDATA/);
});
