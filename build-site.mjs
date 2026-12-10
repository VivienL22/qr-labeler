// Builds the website into ./site (deployed to Cloudflare from site-host/): the app, its configs,
// the legal pages, icons and manifest.
// The claude.ai version lives in ./claude-artifact and is published separately.
// Usage: node build-site.mjs              build ./site
//        node build-site.mjs --github-redirect   also make ./docs (GitHub Pages) send visitors to the new address
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const SITE_URL = 'https://barcode-labeler.barcode-labeler-billing.workers.dev/';
const here = new URL('.', import.meta.url);
const out = new URL('site/', here);
mkdirSync(out, { recursive: true });

// ---- App: served as-is ----
for (const f of ['index.html', 'app.js', 'firebase-config.js', 'billing-config.js']) {
  writeFileSync(new URL(f, out), readFileSync(new URL(f, here)));
}

// ---- Legal pages: legal/*.html bodies wrapped in legal/_layout.html, blanks from legal/config.json ----
const legal = JSON.parse(readFileSync(new URL('legal/config.json', here), 'utf8'));
const layout = readFileSync(new URL('legal/_layout.html', here), 'utf8');
const missing = (what) => `<span class="missing">[${what}]</span>`;
const missingList = [];
for (const page of ['terms', 'privacy', 'refunds']) {
  let body = readFileSync(new URL(`legal/${page}.html`, here), 'utf8');
  const title = body.match(/<!-- TITLE: (.*?) -->/)[1];
  body = body.replace(/<!-- TITLE: .*? -->\r?\n?/, '');
  const email = legal.contactEmail.trim(), operator = legal.operator.trim(), state = legal.state.trim();
  body = body
    .replace(/<a href="mailto:\{\{EMAIL\}\}">\{\{EMAIL\}\}<\/a>/g, email ? `<a href="mailto:${email}">${email}</a>` : missing('contact email'))
    .replace(/\{\{OPERATOR\}\}/g, operator || missing('your name or business name'))
    .replace(/\{\{STATE\}\}/g, state || missing('your state'))
    .replace(/\{\{PHONE\}\}/g, (legal.phone || '').trim() ? `<a href="tel:${legal.phone.replace(/[^0-9+]/g, '')}">${legal.phone.trim()}</a>` : missing('phone number'));
  if (/\{\{/.test(body)) throw new Error('Unfilled placeholder in legal/' + page + '.html');
  if (body.includes('class="missing"')) missingList.push(page);
  writeFileSync(new URL(page + '.html', out), layout.replace(/\{\{TITLE\}\}/g, title).replace('{{UPDATED}}', legal.updated).replace('{{BODY}}', body));
}
if (missingList.length) console.warn('Legal pages still have blanks (fill in legal/config.json): ' + missingList.join(', '));

// ---- Old GitHub Pages address: send visitors to the new site ----
if (process.argv.includes('--github-redirect')) {
  const docs = new URL('docs/', here);
  mkdirSync(docs, { recursive: true });
  const redirect = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Bar-reader has moved</title>
<meta http-equiv="refresh" content="0; url=${SITE_URL}"><link rel="canonical" href="${SITE_URL}">
<meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font:16px system-ui,sans-serif;padding:24px">Bar-reader has moved to <a href="${SITE_URL}">${SITE_URL}</a>.
<script>location.replace(${JSON.stringify(SITE_URL)} + location.search + location.hash);</script></body></html>\n`;
  writeFileSync(new URL('index.html', docs), redirect);
  writeFileSync(new URL('404.html', docs), redirect);
}

// ---- Manifest ----
writeFileSync(new URL('manifest.webmanifest', out), JSON.stringify({
  name: 'Bar-reader',
  short_name: 'Bar-reader',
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
  // White label card with barcode bars, on blue. Units are 1/32 of the icon.
  const u = size / 32;
  const inRect = (x, y, rx, ry, rw, rh) => x >= rx * u && x < (rx + rw) * u && y >= ry * u && y < (ry + rh) * u;
  // [x, width] of each dark bar, inside the card from x=7 to x=25
  const bars = [[8.5, 1], [10, 0.5], [11, 1.5], [13, 0.5], [14, 1], [15.5, 1.5], [17.5, 0.5], [18.5, 1], [20, 0.5], [21, 1.5], [23, 0.5]];
  return (x, y) => {
    if (!inRect(x, y, 6, 9, 20, 14)) return BLUE;
    for (const [bx, bw] of bars) if (inRect(x, y, bx, 11, bw, 10)) return BLUE;
    return WHITE;
  };
}
for (const size of [180, 192, 512]) writeFileSync(new URL(`icon-${size}.png`, out), png(size, iconPixel(size)));

console.log('Built site/: app, configs, terms/privacy/refunds pages, manifest and icons' + (process.argv.includes('--github-redirect') ? '; docs/ now redirects to ' + SITE_URL : ''));
