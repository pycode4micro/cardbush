// @desktop-test {"feature":[""]}
import { build } from 'vite';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchElectronFixture } from './helpers/electron-test-lifecycle.cjs';

const outDir = await mkdtemp(join(tmpdir(), 'cardbush-reading-ui-'));
try {
  await build({
    configFile: false, base: './', logLevel: 'silent', esbuild: { jsx: 'automatic' },
    build: { outDir, rollupOptions: { input: resolve('scripts/helpers/document-reading.html') } },
  });
  const env = { ...process.env, CARDBUSH_READING_FIXTURE: outDir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  process.exitCode = await launchElectronFixture(createRequire(import.meta.url)('electron'),
    ['scripts/inspect-office-preview.cjs', '--self-test'], env);
} finally {
  await rm(outDir, { recursive: true, force: true, maxRetries: 8 });
}
