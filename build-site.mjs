// Builds the standalone website in ./docs (served by GitHub Pages) from index.html (the same page published to claude.ai).
// Usage: node build-site.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const here = new URL('.', import.meta.url);
const out = new URL('docs/', here);
mkdirSync(out, { recursive: true });

// ---- Page: move <title>/<script src>/<style> into <head>, the rest into <body> ----
const src = readFileSync(new URL('index.html', here), 'utf8');
const split = src.indexOf('<div class="wrap">');
if (split < 0) throw new Error('index.html: could not find <div class="wrap">');
const headPart = src.slice(0, split).trim();
const bodyPart = src.slice(split).trim();
const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="description" content="Scan a QR code and see its label, or name it and note where it is.">
<meta name="theme-color" content="#2457d6">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="QR Labeler">
<link rel="manifest" href="manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="icon-192.png">
<link rel="apple-touch-icon" href="icon-180.png">
${headPart}
</head>
<body>
${bodyPart}
</body>
</html>
`;
writeFileSync(new URL('index.html', out), page);

// ---- Manifest ----
writeFileSync(new URL('manifest.webmanifest', out), JSON.stringify({
  name: 'QR Labeler',
  short_name: 'QR Labeler',
  start_url: './',
  scope: './',
  display: 'standalone',
  background_color: '#f5f6f8',
  theme_color: '#2457d6',
  icons: [
    { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: 'icon-512.png', sizes: '512x512', type: 'image/png' }
  ]
}, null, 2) + '\n');

// ---- Icons: blue square with a white QR-style mark, encoded as PNG ----
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const [r, g, b] = pixel(x, y);
      const i = y * (size * 3 + 1) + 1 + x * 3;
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ]);
}
const BLUE = [0x24, 0x57, 0xd6], WHITE = [255, 255, 255];
function iconPixel(size) {
  const u = size / 16;
  const inRect = (x, y, rx, ry, rw, rh) => x >= rx * u && x < (rx + rw) * u && y >= ry * u && y < (ry + rh) * u;
  const finders = [[3, 3], [9, 3], [3, 9]];
  const dots = [[9, 9], [11, 9], [10, 10], [12, 11], [9, 11], [11, 12], [9, 12]];
  return (x, y) => {
    for (const [fx, fy] of finders) {
      if (inRect(x, y, fx, fy, 4, 4)) {
        if (inRect(x, y, fx + 1.4, fy + 1.4, 1.2, 1.2)) return WHITE;
        if (inRect(x, y, fx + 0.8, fy + 0.8, 2.4, 2.4)) return BLUE;
        return WHITE;
      }
    }
    for (const [dx, dy] of dots) if (inRect(x, y, dx, dy, 1.2, 1.2)) return WHITE;
    return BLUE;
  };
}
for (const size of [180, 192, 512]) writeFileSync(new URL(`icon-${size}.png`, out), png(size, iconPixel(size)));

console.log('Built docs/: index.html, manifest.webmanifest, icon-180.png, icon-192.png, icon-512.png');
