// otto — generate per-category illustrative placeholder images.
//
// Self-hosted SVGs (CSP-safe) used as the photo for imported listings whose
// original post had no usable image. The "IMAGEN ILUSTRATIVA" watermark is
// baked in so the disclaimer travels with the image itself. Idempotent.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { CATEGORIES } from '../models/Listing.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, '..', '..', 'public', 'img', 'cat');

const LABELS = {
  electronica: 'Electrónica',
  hogar: 'Hogar',
  vehiculos: 'Vehículos',
  ropa: 'Ropa',
  libros: 'Libros',
  deportes: 'Deportes',
  musica: 'Música',
  servicios: 'Servicios',
  otros: 'Otros',
};

function svgFor(category, label) {
  const initial = (label[0] || '?').toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#14110f"/>
      <stop offset="1" stop-color="#0a0908"/>
    </linearGradient>
    <radialGradient id="glow" cx="28%" cy="22%" r="60%">
      <stop offset="0" stop-color="#b3261e" stop-opacity="0.20"/>
      <stop offset="1" stop-color="#b3261e" stop-opacity="0"/>
    </radialGradient>
    <pattern id="stripes" width="48" height="48" patternTransform="rotate(8)" patternUnits="userSpaceOnUse">
      <rect width="48" height="48" fill="none"/>
      <rect width="24" height="48" fill="#f3efe6" opacity="0.018"/>
    </pattern>
  </defs>
  <rect width="800" height="600" fill="url(#bg)"/>
  <rect width="800" height="600" fill="url(#stripes)"/>
  <rect width="800" height="600" fill="url(#glow)"/>
  <rect x="20" y="20" width="760" height="560" fill="none" stroke="#2a2622" stroke-width="1"/>
  <text x="48" y="64" font-family="Georgia, 'Times New Roman', serif" font-style="italic" font-size="30" fill="#f3efe6">otto</text>
  <text x="400" y="300" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-style="italic" font-size="240" fill="#b3261e" opacity="0.85">${initial}</text>
  <text x="400" y="400" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-style="italic" font-size="44" fill="#f3efe6">${label}</text>
  <text x="400" y="548" text-anchor="middle" font-family="'DejaVu Sans Mono', monospace" font-size="17" letter-spacing="6" fill="#d9a441">IMAGEN ILUSTRATIVA</text>
</svg>
`;
}

fs.mkdirSync(OUT_DIR, { recursive: true });
let n = 0;
for (const cat of CATEGORIES) {
  const label = LABELS[cat] || cat;
  fs.writeFileSync(path.join(OUT_DIR, `${cat}.svg`), svgFor(cat, label), 'utf8');
  n += 1;
}
console.log(`[catimg] wrote ${n} category images to ${OUT_DIR}`);
