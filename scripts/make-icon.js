/**
 * @fileoverview Dev script: renders media/icon.png (256x256) for the Marketplace
 * listing. Uses the same artwork as media/sidebar.svg but with explicit brand
 * colors and a gold rounded tile (sidebar.svg uses currentColor, which
 * would rasterize black-on-transparent).
 *
 * Usage: npm run make:icon
 */

const path = require('path');

// Same shapes as media/sidebar.svg, on a tile in the dashboard's gold.
const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-5 -5.5 34 34" width="34" height="34">
  <rect x="-5" y="-5.5" width="34" height="34" rx="7.5" fill="#e5ac6c"/>
  <g fill="#1d1408">
    <path d="M5.6 2h2.8a.6.6 0 0 1 .6.6V11h9.4a.6.6 0 0 1 .6.6v2.8a.6.6 0 0 1-.6.6H5.6a.6.6 0 0 1-.6-.6V2.6A.6.6 0 0 1 5.6 2z"/>
    <rect x="5" y="18" width="14" height="3" rx=".6"/>
  </g>
</svg>`;

async function main() {
  let sharp;
  try {
    sharp = require('sharp');
  } catch {
    console.error('sharp is not installed. Run: npm install');
    process.exit(1);
  }

  const outPath = path.join(__dirname, '..', 'media', 'icon.png');
  const SIZE = 256;

  // The SVG viewBox is 34px; bump density so the rasterization is crisp at 256px.
  await sharp(Buffer.from(ICON_SVG), { density: 72 * (SIZE / 34) })
    .resize(SIZE, SIZE)
    .png()
    .toFile(outPath);

  console.log('Wrote', outPath, `(${SIZE}x${SIZE})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
