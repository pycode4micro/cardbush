const appListIcon = 'Square44x44Logo';
const targetSizes = [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256];
const alternateForms = ['', '_altform-unplated', '_altform-lightunplated'];

export const msixImageAssets = [
  ['StoreLogo.png', 50, 50],
  [`${appListIcon}.png`, 44, 44],
  ['Square150x150Logo.png', 150, 150],
  ['Wide310x150Logo.png', 310, 150],
  ...[200, 400].flatMap(scale => [[appListIcon, 44], ['Square150x150Logo', 150]]
    .map(([name, size]) => [`${name}.scale-${scale}.png`, size * scale / 100, size * scale / 100])),
  ...targetSizes.flatMap(size => alternateForms.map(form => [`${appListIcon}.targetsize-${size}${form}.png`, size, size])),
];
