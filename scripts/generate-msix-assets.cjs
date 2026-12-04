const { app, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

app.whenReady().then(async () => {
  if (!process.argv[2]) throw new Error('An MSIX asset output directory is required.');
  const output = path.resolve(process.argv[2]);
  const source = nativeImage.createFromPath(path.join(__dirname, '../assets/cardbush-app-icon.png'));
  if (source.isEmpty()) throw new Error('CardBush icon could not be loaded.');
  fs.mkdirSync(output, { recursive: true });
  const { msixImageAssets } = await import('./msix-assets.mjs');
  for (const [name, width, height] of msixImageAssets) {
    const side = Math.min(width, height);
    const image = source.resize({ width: side, height: side, quality: 'best' });
    const pixels = image.toBitmap({ scaleFactor: 1 });
    const canvas = Buffer.alloc(width * height * 4);
    const left = Math.floor((width - side) / 2);
    const top = Math.floor((height - side) / 2);
    for (let row = 0; row < side; row++) {
      pixels.copy(canvas, ((top + row) * width + left) * 4, row * side * 4, (row + 1) * side * 4);
    }
    fs.writeFileSync(path.join(output, name), nativeImage.createFromBitmap(canvas, { width, height, scaleFactor: 1 }).toPNG());
  }
  console.log(`Generated CardBush MSIX assets in ${output}`);
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
