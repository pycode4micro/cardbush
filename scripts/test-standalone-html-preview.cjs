// @desktop-test {"release":[""]}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const { pathToFileURL } = require('node:url');
const electron = require('electron');

const temporary = fs.realpathSync.native(os.tmpdir());
if (typeof electron === 'string') {
  const profile = fs.mkdtempSync(path.join(temporary, 'cardbush-html-preview-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const result = spawnSync(electron, [__filename, profile], { env, stdio: 'inherit', windowsHide: true, timeout: 40_000 });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    assert.equal(path.dirname(fs.realpathSync.native(profile)), temporary);
    assert.ok(path.basename(profile).startsWith('cardbush-html-preview-'));
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
} else {
  const { app, BrowserWindow, nativeImage } = electron;
  app.setPath('userData', process.argv[2]);
  app.on('window-all-closed', () => {});
  async function run() {
    await app.whenReady();
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
    const { startProductMcpManagement } = await import('../dist-electron/productMcpManagement.mjs');
    const { previewStandaloneHtml } = require('../dist-electron/homeComponentPreview.js');
    let requests = 0;
    const server = createServer((_request, response) => { requests++; response.end('unapproved'); });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/probe`;
    const localFixture = path.join(app.getPath('userData'), 'unapproved.js');
    fs.writeFileSync(localFixture, 'document.querySelector("canvas").getContext("2d").clearRect(0,0,320,180);');
    const endpoint = await startProductMcpManagement(() => assert.fail('Standalone preview must not access product state'),
      undefined, undefined, undefined, previewStandaloneHtml);
    const client = new Client({ name: 'isolated-preview-test', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), {
        requestInit: { headers: { Authorization: `Bearer ${endpoint.token}` } },
      }));
      assert.ok((await client.listTools()).tools.some(tool => tool.name === 'preview_html'));
      const capture = async (rgb, width = 320, height = 180) => {
        const html = `<!doctype html><style>body{margin:0;overflow:hidden}canvas{display:block}</style><canvas width="${width}" height="${height}"></canvas>
          <img src="${url}"><script>const c=document.querySelector('canvas').getContext('2d');
          c.fillStyle='rgb(${rgb.join(',')})';c.fillRect(0,0,${width},${height});fetch(${JSON.stringify(url)}).catch(()=>{});</script>
          <script src="${pathToFileURL(localFixture).href}"></script>`;
        const result = await client.callTool({ name: 'preview_html', arguments: { html, width, height } });
        assert.notEqual(result.isError, true, JSON.stringify(result.content[0]));
        const receipt = JSON.parse(result.content[0].text);
        const bytes = Buffer.from(result.content[1].data, 'base64');
        assert.equal(result.content[1].mimeType, 'image/png');
        assert.deepEqual(receipt, { status: 'captured', mode: 'isolated-preview',
          sourceSha256: createHash('sha256').update(html).digest('hex'), width, height });
        assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height]);
        const image = nativeImage.createFromBuffer(bytes);
        const bitmap = image.toBitmap();
        for (const [x, y] of [[Math.floor(width / 2), Math.floor(height / 2)], [width - 12, height - 12]]) {
          const position = (y * width + x) * 4;
          assert.deepEqual([...bitmap.subarray(position, position + 4)], [...rgb.slice().reverse(), 255]);
        }
        return createHash('sha256').update(bytes).digest('hex');
      };
      const first = await capture([12, 84, 168]);
      const interrupted = new AbortController();
      app.once('browser-window-created', () => setImmediate(() => interrupted.abort()));
      await assert.rejects(previewStandaloneHtml({html: '<p>cancelled</p>', width: 320, height: 180}, interrupted.signal), /COMPONENT_PREVIEW_CANCELLED/);
      assert.equal(BrowserWindow.getAllWindows().length, 0);
      assert.notEqual(await capture([168, 84, 12]), first);
      await capture([42, 90, 175], 1920, 1080);
      assert.equal(requests, 0, 'HTML may not reach a host network endpoint');
      const invalid = await client.callTool({ name: 'preview_html', arguments: { html: '<p>draft</p>', width: 319, height: 180 } });
      assert.equal(invalid.isError, true);
      console.log('Standalone HTML tool captured distinct Canvas frames, blocked network and local file access, and recovered after cancellation.');
    } finally {
      await client.close();
      await endpoint.close();
      await new Promise(resolve => server.close(resolve));
    }
  }
  run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
}
